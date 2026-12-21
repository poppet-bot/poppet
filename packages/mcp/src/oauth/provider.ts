import type {
  AuthOptions,
  FetchLike,
  OAuthClientProvider,
  OAuthDiscoveryState,
  StoredOAuthClientInformation,
  StoredOAuthTokens,
} from "@modelcontextprotocol/client";
import { ApiKeyStore } from "@poppet/credentials";
import { SecretStore } from "@poppet/secrets";
import { Data, Effect, Option, Redacted, Schema } from "effect";

import type { MCPOAuthServer, Working } from "#src/oauth/record";

export class MCPSignInError extends Data.TaggedError("MCPSignInError")<{
  readonly message: string;
}> {}

export const resourceMetadata = (config: MCPOAuthServer, advertised: URL | undefined) => {
  const explicit = config.oauth.resourceMetadataUrl;

  if (explicit !== undefined) {
    return new URL(explicit);
  }

  if (advertised !== undefined && advertised.origin !== new URL(config.url).origin) {
    throw new MCPSignInError({
      message: `MCP ${config.id}: the OAuth resource metadata must use the MCP server origin.`,
    });
  }

  return advertised;
};

const JSONObject = Schema.fromJsonString(Schema.JsonObject);

const json = <A extends object>(value: A) =>
  Schema.decodeUnknownSync(JSONObject)(JSON.stringify(value));

const RedirectURIs = Schema.Struct({ redirect_uris: Schema.Array(Schema.String) });

export const registeredRedirect = (record: Working) =>
  record.client === undefined
    ? undefined
    : Option.getOrUndefined(Schema.decodeUnknownOption(RedirectURIs)(record.client))
        ?.redirect_uris[0];

const Stamped = Schema.Struct({ client_id: Schema.String, issuer: Schema.String });

export interface Session {
  verifier?: string;
}

interface ProviderOptions {
  readonly redirectUri: string;
  readonly state?: string;
  readonly secret: string | undefined;
  readonly allowRegistration?: boolean;
  readonly redirect: (url: URL) => void;
  readonly now: () => number;
}

export const oauthClientProvider = (
  config: MCPOAuthServer,
  record: Working,
  session: Session,
  options: ProviderOptions,
): OAuthClientProvider => {
  const configured = config.oauth.clientId;

  const provider: OAuthClientProvider = {
    redirectUrl: options.redirectUri,
    clientMetadata: {
      client_name: "Poppet",
      redirect_uris: [options.redirectUri],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: options.secret === undefined ? "none" : "client_secret_basic",
    },
    clientInformation: () => {
      if (configured === undefined) {
        // SAFETY: saveClientInformation stores only SDK-validated registrations.
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion
        return record.client as StoredOAuthClientInformation | undefined;
      }

      const information: StoredOAuthClientInformation = { client_id: configured };
      const saved = Option.getOrUndefined(Schema.decodeUnknownOption(Stamped)(record.client));
      const issuer = saved?.client_id === configured ? saved.issuer : undefined;

      if (options.secret !== undefined) {
        information.client_secret = options.secret;
      }

      if (issuer !== undefined) {
        information.issuer = issuer;
      }

      return information;
    },
    ...(options.allowRegistration !== false && {
      saveClientInformation: (information: StoredOAuthClientInformation) => {
        record.client =
          configured === undefined
            ? json(information)
            : json({ client_id: configured, issuer: information.issuer });
      },
    }),
    // SAFETY: saveTokens stores only SDK-validated token responses.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    tokens: () => record.tokens as StoredOAuthTokens | undefined,
    saveTokens: (tokens) => {
      record.tokens = json(tokens);
      record.tokensSavedAt = options.now();
    },
    redirectToAuthorization: options.redirect,
    saveCodeVerifier: (verifier) => {
      session.verifier = verifier;
    },
    codeVerifier: () => {
      if (session.verifier === undefined) {
        throw new Error("No sign-in is in progress.");
      }

      return session.verifier;
    },
    saveDiscoveryState: (state) => {
      record.discovery = json(state);
    },
    // SAFETY: saveDiscoveryState stores only SDK-validated discovery results.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    discoveryState: () => record.discovery as OAuthDiscoveryState | undefined,
    invalidateCredentials: (scope) => {
      if (scope === "all" || scope === "client") {
        delete record.client;
      }

      if (scope === "all" || scope === "tokens") {
        delete record.tokens;
        delete record.tokensSavedAt;
      }

      if (scope === "all" || scope === "discovery") {
        delete record.discovery;
      }

      if (scope === "all" || scope === "verifier") {
        delete session.verifier;
      }
    },
  };

  const state = options.state;

  if (state !== undefined) {
    provider.state = () => state;
  }

  return provider;
};

export const clientSecret = (config: MCPOAuthServer) =>
  Effect.gen(function* () {
    const reference = config.oauth.clientSecret;

    if (reference === undefined) {
      return undefined;
    }

    if ("secret" in reference) {
      const value = yield* SecretStore.use((store) => store.read(reference.secret)).pipe(
        Effect.mapError(
          (error) => new MCPSignInError({ message: `MCP ${config.id}: ${error.message}` }),
        ),
      );

      return Redacted.value(value);
    }

    const key = yield* ApiKeyStore.use((store) => store.read(reference.credential)).pipe(
      Effect.mapError(
        () => new MCPSignInError({ message: `MCP ${config.id}: cannot read the client secret.` }),
      ),
    );

    if (key === null) {
      return yield* Effect.fail(
        new MCPSignInError({
          message: `MCP ${config.id}: the client secret credential ${reference.credential} is missing.`,
        }),
      );
    }

    return Redacted.value(key);
  });

export const authOptions = (config: MCPOAuthServer, fetchFn: FetchLike) => {
  const options: AuthOptions = { serverUrl: config.url, fetchFn };

  if (config.oauth.resourceMetadataUrl !== undefined) {
    options.resourceMetadataUrl = new URL(config.oauth.resourceMetadataUrl);
  }

  if (config.oauth.scopes !== undefined) {
    options.scope = config.oauth.scopes.join(" ");
  }

  return options;
};
