import { join } from "node:path";

import {
  CredentialInput,
  Provider,
  ProviderConnection,
  ProviderEnvironment,
  ProviderId,
  ProviderError,
  verifyModel,
  invalidRequest,
} from "@poppet/provider";
import type {
  ConnectionOperations,
  ProviderOperations,
  ProviderRegistration,
} from "@poppet/provider";
import type { Redacted } from "effect";
import { Config, Context, Effect, Layer, Option, Schema } from "effect";

import { readCredentialFile } from "#src/inspection";
import { protectedJsonStore } from "#src/json-store";

export const ApiKey = Schema.RedactedFromValue(
  Schema.NonEmptyString.check(Schema.isPattern(/^\S{1,8192}$/)),
);

interface StoreOperations {
  readonly read: (
    provider: ProviderId,
  ) => Effect.Effect<Redacted.Redacted<string> | null, ProviderError>;
  readonly write: (
    provider: ProviderId,
    key: Redacted.Redacted<string>,
  ) => Effect.Effect<void, ProviderError>;
  readonly remove: (provider: ProviderId) => Effect.Effect<void, ProviderError>;
  /** Reads a key the host maps to a secret store entry, or null when none is mapped. */
  readonly readSecret: (
    provider: ProviderId,
  ) => Effect.Effect<Redacted.Redacted<string> | null, ProviderError>;
}

export class ApiKeyStore extends Context.Service<ApiKeyStore, StoreOperations>()(
  "poppet/ApiKeyStore",
) {}

const SavedKeyRecord = Schema.Struct({
  version: Schema.Literal(1),
  provider: ProviderId,
  key: ApiKey,
});

const SavedKey = Schema.fromJsonString(SavedKeyRecord);

const storageError = (provider: ProviderId) =>
  new ProviderError({
    provider,
    reason: "authentication",
    message: `Cannot read or write Poppet's protected ${provider} credentials.`,
  });

const environmentApiKey = (provider: ProviderId, environment: string) =>
  Config.schema(ApiKey, environment).pipe(
    Config.option,
    Effect.mapError(
      () =>
        new ProviderError({
          provider,
          reason: "authentication",
          message: `${environment} must contain a nonempty API key without whitespace.`,
        }),
    ),
  );

export const ApiKeyStoreLive = Layer.effect(
  ApiKeyStore,
  Effect.gen(function* () {
    const config = yield* ProviderEnvironment;

    const store = protectedJsonStore({
      directory: join(config.dataDirectory, "auth"),
      maxBytes: 65_536,
      nameSchema: ProviderId,
      valueSchema: SavedKeyRecord,
      ownerOf: (saved) => saved.provider,
      failure: storageError,
      lockRetry: { delay: "20 millis", times: 10 },
    });

    return {
      read: (provider) =>
        store.read(provider).pipe(Effect.map((saved) => (saved === null ? null : saved.key))),
      write: (provider, key) => store.replace(provider, { version: 1, provider, key }),
      remove: (provider) => store.replace(provider, null),
      readSecret: config.readSecret ?? (() => Effect.succeed(null)),
    } satisfies StoreOperations;
  }),
);

export const findApiKey = (provider: ProviderId, environment: string) =>
  Effect.gen(function* () {
    const configured = Option.getOrNull(yield* environmentApiKey(provider, environment));

    if (configured !== null) {
      return { key: configured, source: "environment" as const };
    }

    const store = yield* ApiKeyStore;
    const secret = yield* store.readSecret(provider);

    if (secret !== null) {
      return { key: secret, source: "secret" as const };
    }

    const saved = yield* store.read(provider);

    return { key: saved, source: saved === null ? null : ("stored" as const) };
  });

export const saveApiKey = (provider: ProviderId) =>
  Effect.gen(function* () {
    const input = yield* CredentialInput;

    const key = yield* input.readKey(provider);

    yield* ApiKeyStore.use((store) => store.write(provider, key));
  });

const loadOptionalApiKey = (provider: ProviderId, environment: string) =>
  findApiKey(provider, environment).pipe(
    Effect.provide(ApiKeyStoreLive),
    Effect.map(({ key }) => key),
    Effect.mapError((error) => (error instanceof ProviderError ? error : storageError(provider))),
  );

export const loadApiKey = (provider: ProviderId, environment: string) =>
  loadOptionalApiKey(provider, environment).pipe(
    Effect.flatMap((key) =>
      key !== null
        ? Effect.succeed(key)
        : Effect.fail(
            new ProviderError({
              provider,
              reason: "authentication",
              message: `Run provider login ${provider} or set ${environment}.`,
            }),
          ),
    ),
  );

const makeApiKeyConnection = (provider: ProviderOperations, environment: string) =>
  Effect.gen(function* () {
    const store = yield* ApiKeyStore;
    const id = provider.id;

    return {
      login: () =>
        saveApiKey(id).pipe(
          Effect.provideService(ApiKeyStore, store),
          Effect.as(`API key saved for ${id}.`),
        ),
      status: findApiKey(id, environment).pipe(
        Effect.provideService(ApiKeyStore, store),
        Effect.map(({ key, source }) => ({ provider: id, connected: key !== null, source })),
      ),
      logout: store
        .remove(id)
        .pipe(
          Effect.as(
            `Saved ${id} API key removed. An environment API key, if set, still overrides local storage. Remote keys are not revoked.`,
          ),
        ),
      verify: (modelId) =>
        Effect.gen(function* () {
          if (modelId === null) {
            return yield* Effect.fail(invalidRequest(id, "Choose a model in config.json."));
          }

          const model = yield* provider.resolve(modelId);

          if (model.description.provider !== id || model.description.id !== modelId) {
            return yield* Effect.fail(
              invalidRequest(
                id,
                "The provider resolved a different model. No fallback is allowed.",
              ),
            );
          }

          yield* verifyModel(model);

          return model.description.id;
        }),
    } satisfies ConnectionOperations;
  });

export const inspectSavedApiKey = (provider: ProviderId, environment: string, directory: string) =>
  Effect.gen(function* () {
    const configured = yield* environmentApiKey(provider, environment);

    if (Option.isSome(configured)) {
      return { connected: true, expiresAt: null, source: "local" as const };
    }

    const text = yield* Effect.tryPromise(() => readCredentialFile(directory, `${provider}.json`));

    if (text === null) {
      return { connected: false, expiresAt: null, source: "saved" as const };
    }

    const saved = yield* Schema.decodeUnknownEffect(SavedKey, { onExcessProperty: "error" })(text);

    if (saved.provider !== provider) {
      return yield* Effect.fail(storageError(provider));
    }

    return { connected: true, expiresAt: null, source: "saved" as const };
  }).pipe(Effect.mapError(() => storageError(provider)));

export const apiKeyProvider = (options: {
  readonly id: ProviderId;
  readonly name: string;
  readonly environment: string;
  readonly make: (
    key: Effect.Effect<Redacted.Redacted<string>, ProviderError>,
    optionalKey: Effect.Effect<Redacted.Redacted<string> | null, ProviderError>,
  ) => ProviderOperations;
}) => {
  const key = loadApiKey(options.id, options.environment);
  const optionalKey = loadOptionalApiKey(options.id, options.environment);

  const inference = Layer.effect(
    Provider,
    Effect.gen(function* () {
      const environment = yield* ProviderEnvironment;

      return options.make(
        key.pipe(Effect.provideService(ProviderEnvironment, environment)),
        optionalKey.pipe(Effect.provideService(ProviderEnvironment, environment)),
      );
    }),
  );

  const layer = Layer.effect(
    ProviderConnection,
    Provider.use((provider) => makeApiKeyConnection(provider, options.environment)),
  ).pipe(Layer.provideMerge([inference, ApiKeyStoreLive]));

  return {
    registration: {
      id: options.id,
      name: options.name,
      authentication: {
        apiKey: true,
        help: `Login prompts for an API key with hidden input. ${options.environment} overrides saved keys for inference.`,
      },
      inspectSaved: (directory) => inspectSavedApiKey(options.id, options.environment, directory),
      layer,
    } satisfies ProviderRegistration,
  };
};
