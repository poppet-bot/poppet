import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

import { auth, extractWWWAuthenticateParams } from "@modelcontextprotocol/client";
import { timeoutSeconds } from "@poppet/io";
import { Data, Effect, Schema } from "effect";

import { oauthFetch } from "#src/oauth/oauth-network";
import {
  authOptions,
  clientSecret,
  oauthClientProvider,
  MCPSignInError,
  registeredRedirect,
  resourceMetadata,
} from "#src/oauth/provider";
import { accessToken, MCPSignIns, tokenForServer } from "#src/oauth/record";
import type { MCPOAuthServer, SavedSignIn, Working } from "#src/oauth/record";

export class MCPLoginRequired extends Data.TaggedError("MCPLoginRequired")<{
  readonly message: string;
}> {}

const login = (id: string) => `Run poppet mcp login ${id}.`;

const required = (id: string, reason: string) =>
  new MCPLoginRequired({ message: `MCP ${id}: ${reason} ${login(id)}` });

export const runtimeAuthorization = (config: MCPOAuthServer, now: () => number) =>
  Effect.gen(function* () {
    const signIns = yield* MCPSignIns;
    const secret = yield* clientSecret(config);
    const read = signIns.read(config.id);
    const initial = tokenForServer(yield* read, config);

    if (initial === null) {
      return yield* Effect.fail(required(config.id, "sign-in required."));
    }

    let token = initial.access_token;
    const seenSecrets = new Set<string>();

    const track = (value: string | undefined) => {
      if (value !== undefined && value.length > 0) {
        seenSecrets.add(value);
      }
    };

    track(secret);
    track(initial.access_token);
    track(initial.refresh_token);

    let loginRequired = false;
    const server = new URL(config.url);
    const fetchWithSignal = yield* oauthFetch(server);
    const operationMs = (yield* timeoutSeconds("mcpOAuthOperationSeconds")) * 1000;
    const graceMs = (yield* timeoutSeconds("mcpOAuthRequestSeconds")) * 1000;
    const run = Effect.runPromiseWith(yield* Effect.context());

    const readToken = read.pipe(
      Effect.flatMap((current) => {
        const latest = tokenForServer(current, config);

        if (latest === null || loginRequired) {
          loginRequired = true;

          return Effect.fail(required(config.id, "sign-in required."));
        }

        track(latest.access_token);
        track(latest.refresh_token);
        token = latest.access_token;

        return Effect.succeed(token);
      }),
    );

    const exchange = (record: Working, refreshToken: string | undefined) =>
      // The MCP SDK inspects the original rejection, so it passes through unchanged.
      // @effect-diagnostics-next-line unknownInEffectCatch:off
      Effect.tryPromise({
        try: async (signal) => {
          if (refreshToken === undefined) {
            delete record.tokens;
            delete record.tokensSavedAt;

            return;
          }

          const advertised = record.discovery?.resourceMetadataUrl;

          if (Schema.is(Schema.String)(advertised)) {
            resourceMetadata(config, new URL(advertised));
          }

          const fetchFn = fetchWithSignal(
            AbortSignal.any([signal, AbortSignal.timeout(operationMs)]),
          );

          const provider = oauthClientProvider(
            config,
            record,
            {},
            {
              redirectUri: registeredRedirect(record) ?? "http://127.0.0.1/auth/callback",
              secret,
              allowRegistration: false,
              now,
              redirect: () => {
                throw new Error("Sign-in required.");
              },
            },
          );

          try {
            await auth(provider, authOptions(config, fetchFn));
          } catch (cause) {
            if (accessToken(record) !== null) {
              throw cause;
            }
          }

          const refreshed = accessToken(record);
          track(refreshed?.access_token);
          track(refreshed?.refresh_token);
        },
        catch: (cause) => cause,
      });

    const refresh = async (rejected: string, response: Response, signal?: AbortSignal) => {
      // Refresh stays bound to the saved issuer and registration.
      resourceMetadata(config, extractWWWAuthenticateParams(response).resourceMetadataUrl);
      const id = randomUUID();

      const renew = (current: SavedSignIn, refreshToken: string | undefined) =>
        Effect.uninterruptibleMask((restore) =>
          Effect.gen(function* () {
            let claimed = false;
            yield* signIns.update(config.id, (previous) => {
              if (!isDeepStrictEqual(previous, current)) {
                return Effect.succeed(previous);
              }

              claimed = true;

              return Effect.succeed({
                ...current,
                refreshLease: { id, expiresAt: Date.now() + operationMs + graceMs },
              });
            });

            if (!claimed) {
              return false;
            }

            const { refreshLease: _lease, ...original } = current;
            const record = { ...original };

            let held = true;

            const save = (next: SavedSignIn) =>
              signIns.update(config.id, (previous) => {
                held = previous?.refreshLease?.id === id;

                return Effect.succeed(held ? next : previous);
              });

            yield* restore(exchange(record, refreshToken)).pipe(
              Effect.andThen(save(record)),
              Effect.onError(() =>
                save(original).pipe(
                  Effect.catch(() =>
                    Effect.logWarning("could not release MCP OAuth refresh lease").pipe(
                      Effect.annotateLogs({ server: config.id }),
                    ),
                  ),
                ),
              ),
            );

            if (!held) {
              return false;
            }

            yield* readToken;

            return true;
          }),
        );

      return run(
        Effect.gen(function* () {
          const limit = Date.now() + operationMs + 2 * graceMs;

          while (true) {
            const current = yield* read;
            const latest = tokenForServer(current, config);

            if (current === null || latest === null) {
              break;
            }

            if (latest.access_token !== rejected) {
              track(latest.access_token);
              track(latest.refresh_token);
              token = latest.access_token;

              return;
            }

            if (Date.now() >= limit) {
              return yield* new MCPSignInError({ message: "MCP OAuth refresh timed out." });
            }

            if (
              current.refreshLease === undefined ||
              current.refreshLease.expiresAt <= Date.now()
            ) {
              if (yield* renew(current, latest.refresh_token)) {
                return;
              }
            } else {
              yield* Effect.sleep("50 millis");
            }
          }

          loginRequired = true;

          return yield* Effect.fail(required(config.id, "the saved sign-in was rejected."));
        }),
        signal === undefined ? undefined : { signal },
      );
    };

    return {
      readToken: () => run(readToken),
      refresh,
      token: () => token,
      secrets: () => [...seenSecrets],
      loginRequired: () => loginRequired,
    };
  });

export type RuntimeAuthorization = Effect.Success<ReturnType<typeof runtimeAuthorization>>;
