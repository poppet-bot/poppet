import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

import { auth, extractWWWAuthenticateParams, OAuthError } from "@modelcontextprotocol/client";
import type { AuthOptions } from "@modelcontextprotocol/client";
import { timeoutSeconds } from "@poppet/io";
import { authorizeInBrowser, startCallback } from "@poppet/sign-in";
import type { BrowserOptions, SignInError } from "@poppet/sign-in";
import { Data, Effect, Option, Schema } from "effect";

import { BlockedOAuthEndpoint, oauthAddress, oauthFetch } from "#src/oauth/oauth-network";
import {
  authOptions,
  clientSecret,
  oauthClientProvider,
  MCPSignInError,
  registeredRedirect,
  resourceMetadata,
} from "#src/oauth/provider";
import type { Session } from "#src/oauth/provider";
import { accessToken, MCPSignIns, tokenForServer } from "#src/oauth/record";
import type { MCPOAuthServer, SavedSignIn, Working } from "#src/oauth/record";

export class MCPLoginRequired extends Data.TaggedError("MCPLoginRequired")<{
  readonly message: string;
}> {}

const login = (id: string) => `Run poppet mcp login ${id}.`;

const required = (id: string, reason: string) =>
  new MCPLoginRequired({ message: `MCP ${id}: ${reason} ${login(id)}` });

const copy = (saved: SavedSignIn | null, url: string): Working =>
  saved === null || saved.url !== url ? { url } : { ...saved };

const Issued = Schema.Struct({
  expires_in: Schema.optionalKey(Schema.Number),
  scope: Schema.optionalKey(Schema.String),
});

export const signInStatus = (config: MCPOAuthServer) =>
  Effect.gen(function* () {
    const saved = yield* MCPSignIns.use((signIns) => signIns.read(config.id));
    const token = tokenForServer(saved, config);

    const details = Option.getOrElse(Schema.decodeUnknownOption(Issued)(saved?.tokens ?? {}), () =>
      Issued.make({}),
    );

    return {
      signedIn: token !== null,
      expiresAt:
        token === null || details.expires_in === undefined || saved?.tokensSavedAt === undefined
          ? null
          : saved.tokensSavedAt + details.expires_in * 1000,
      scopes: token === null ? [] : (details.scope?.split(" ").filter(Boolean) ?? []),
    };
  });

export interface SignInOptions<E> extends Omit<BrowserOptions<E>, "service"> {
  readonly now: () => number;
}

export const signIn = <E>(config: MCPOAuthServer, options: SignInOptions<E>) =>
  Effect.scoped(
    Effect.gen(function* () {
      const signIns = yield* MCPSignIns;
      const secret = yield* clientSecret(config);
      const server = new URL(config.url);
      const fetchWithSignal = yield* oauthFetch(server);
      const operationMs = (yield* timeoutSeconds("mcpOAuthOperationSeconds")) * 1000;
      const session: Session = {};
      let authorizationURL: URL | undefined;

      const callback = yield* startCallback({
        port: config.oauth.callbackPort ?? null,
        service: `MCP ${config.id}`,
        received: "Return to your terminal while Poppet finishes signing in.",
        accept: (code, parameters) =>
          parameters.getAll("iss").length > 1
            ? null
            : { code, iss: parameters.get("iss") ?? undefined },
      });

      const failure = (cause: unknown) => {
        if (cause instanceof MCPSignInError) {
          return cause;
        }

        if (cause instanceof BlockedOAuthEndpoint) {
          return new MCPSignInError({ message: `MCP ${config.id}: ${cause.message}` });
        }

        const code =
          OAuthError.isInstance(cause) && /^[a-z0-9_]{1,64}$/.test(cause.code)
            ? cause.code
            : undefined;

        return new MCPSignInError({
          message:
            code === undefined
              ? `MCP ${config.id}: sign-in failed. Check the server's OAuth configuration.`
              : `MCP ${config.id}: sign-in failed (${code}). Check the server's OAuth configuration.`,
        });
      };

      const provider = (record: Working) =>
        oauthClientProvider(config, record, session, {
          redirectUri: callback.redirectUri,
          state: callback.state,
          secret,
          now: options.now,
          redirect: (url) => {
            authorizationURL = url;
          },
        });

      const challenge = yield* Effect.tryPromise({
        try: async (signal) => {
          const response = await fetchWithSignal(signal)(config.url, {
            method: "GET",
            headers: { Accept: "application/json, text/event-stream" },
          });

          const parameters = response.status === 401 ? extractWWWAuthenticateParams(response) : {};
          await response.body?.cancel();

          return {
            ...parameters,
            resourceMetadataUrl: resourceMetadata(config, parameters.resourceMetadataUrl),
          };
        },
        catch: failure,
      });

      const saved = yield* signIns.read(config.id);
      const record = copy(saved, config.url);
      delete record.refreshLease;

      const target = yield* Effect.tryPromise({
        try: async (signal) => {
          const deadline = AbortSignal.any([signal, AbortSignal.timeout(operationMs)]);
          const authorization = authOptions(config, fetchWithSignal(deadline));
          const advertised = challenge.resourceMetadataUrl?.href;

          if (record.discovery?.resourceMetadataUrl !== advertised) {
            delete record.discovery;
          }

          if (
            config.oauth.clientId === undefined &&
            registeredRedirect(record) !== callback.redirectUri
          ) {
            delete record.client;
          }

          if (challenge.resourceMetadataUrl !== undefined) {
            authorization.resourceMetadataUrl = challenge.resourceMetadataUrl;
          }

          if (authorization.scope === undefined && challenge.scope !== undefined) {
            authorization.scope = challenge.scope;
          }

          const result = await auth(provider(record), {
            ...authorization,
            forceReauthorization: true,
          });

          if (result !== "REDIRECT" || authorizationURL === undefined) {
            throw new MCPSignInError({
              message: `MCP ${config.id}: the authorization server did not start a browser sign-in.`,
            });
          }

          await oauthAddress(server, authorizationURL, deadline);

          return authorizationURL;
        },
        catch: failure,
      });

      const { code, iss } = yield* authorizeInBrowser(callback, target.href, {
        ...options,
        service: `MCP ${config.id}`,
      });

      yield* Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          yield* restore(
            Effect.tryPromise({
              try: async (signal) => {
                const fetchFn = fetchWithSignal(
                  AbortSignal.any([signal, AbortSignal.timeout(operationMs)]),
                );

                const exchange: AuthOptions = {
                  ...authOptions(config, fetchFn),
                  authorizationCode: code,
                };

                if (iss !== undefined) {
                  exchange.iss = iss;
                }

                await auth(provider(record), exchange);

                if (accessToken(record) === null) {
                  throw new MCPSignInError({
                    message: `MCP ${config.id}: no access token was issued.`,
                  });
                }
              },
              catch: failure,
            }),
          );

          yield* signIns.update(config.id, (current) =>
            isDeepStrictEqual(current, saved)
              ? Effect.succeed(record)
              : Effect.fail(
                  new MCPSignInError({
                    message: `MCP ${config.id}: the saved sign-in changed during authorization. Sign in again.`,
                  }),
                ),
          );
        }),
      );
    }),
  );

export const signOut = (id: string) =>
  MCPSignIns.use((signIns) =>
    signIns.update(id, (saved) => {
      if (saved === null) {
        return Effect.succeed(null);
      }

      const { tokens: _tokens, tokensSavedAt: _savedAt, refreshLease: _lease, ...rest } = saved;

      return Effect.succeed(rest);
    }),
  );

export const forgetSignIn = (id: string) =>
  MCPSignIns.use((signIns) => signIns.update(id, () => Effect.succeed(null)));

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

export type { SignInError };
