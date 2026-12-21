import { isDeepStrictEqual } from "node:util";

import { auth, extractWWWAuthenticateParams, OAuthError } from "@modelcontextprotocol/client";
import type { AuthOptions } from "@modelcontextprotocol/client";
import { timeoutSeconds } from "@poppet/io";
import { authorizeInBrowser, startCallback } from "@poppet/sign-in";
import type { BrowserOptions, SignInError } from "@poppet/sign-in";
import { Effect, Option, Schema } from "effect";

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

export type { SignInError };
