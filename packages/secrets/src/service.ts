import { ApiKeyStore, findApiKey, inspectSavedApiKey, saveApiKey } from "@poppet/credentials";
import { timeout } from "@poppet/io";
import type { Redacted } from "effect";
import { Context, Effect, Layer } from "effect";

import { secretsConfiguration } from "#src/config";
import { readEnvironment, SecretError } from "#src/one-password";

export { SecretError };

export const onePasswordCredentialId = "onepassword";
export const onePasswordTokenEnv = "POPPET_OP_SERVICE_ACCOUNT_TOKEN";

export const findOnePasswordToken = findApiKey(onePasswordCredentialId, onePasswordTokenEnv);

export const saveOnePasswordToken = saveApiKey(onePasswordCredentialId);

export const removeOnePasswordToken = ApiKeyStore.use((store) =>
  store.remove(onePasswordCredentialId),
);

export const inspectSavedOnePasswordToken = (directory: string) =>
  inspectSavedApiKey(onePasswordCredentialId, onePasswordTokenEnv, directory);

interface SecretOperations {
  /** The names config.json allows, in order. Empty when secrets are off. */
  readonly names: ReadonlyArray<string>;
  /** The names Bash may request, and whether scheduled runs may request them. */
  readonly bash: ReadonlyArray<{ readonly name: string; readonly scheduled: boolean }>;
  /** Reads one allowed secret, reusing values read within `timeouts.secretsCacheSeconds`. */
  readonly read: (name: string) => Effect.Effect<Redacted.Redacted<string>, SecretError>;
  /** Reads the secret `secrets.apiKeys` maps to a provider or `jev`, or null when none is. */
  readonly readApiKey: (
    owner: string,
  ) => Effect.Effect<Redacted.Redacted<string> | null, SecretError>;
  /** Reads the secret `secrets.gatewayTokens` maps to a gateway token ID, or null when none is. */
  readonly readGatewayToken: (
    token: string,
  ) => Effect.Effect<Redacted.Redacted<string> | null, SecretError>;
}

export class SecretStore extends Context.Service<SecretStore, SecretOperations>()(
  "poppet/SecretStore",
) {}

const notConfigured = new SecretError({
  message: "Secrets are not configured. Add a secrets section to config.json.",
});

/** `command` replaces the `op` executable, so tests can run a fixture. */
export const makeSecretStoreLive = (command?: (executable: string) => ReadonlyArray<string>) =>
  Layer.effect(
    SecretStore,
    Effect.gen(function* () {
      const settings = yield* secretsConfiguration;
      const keys = yield* ApiKeyStore;

      if (settings === null) {
        return {
          names: [],
          bash: [],
          read: () => Effect.fail(notConfigured),
          readApiKey: () => Effect.succeed(null),
          readGatewayToken: () => Effect.succeed(null),
        } satisfies SecretOperations;
      }

      const executable = settings.onePassword.executable ?? "op";

      const fetch = Effect.gen(function* () {
        const { key } = yield* findOnePasswordToken.pipe(
          Effect.provideService(ApiKeyStore, keys),
          Effect.mapError((error) => new SecretError({ message: error.message })),
        );

        if (key === null) {
          return yield* Effect.fail(
            new SecretError({
              message: `No 1Password service account token. Run poppet secrets login or set ${onePasswordTokenEnv}.`,
            }),
          );
        }

        return yield* readEnvironment({
          command: command?.(executable) ?? [executable],
          environment: settings.onePassword.environment,
          token: key,
        });
      });

      const [cached, invalidate] = yield* Effect.cachedInvalidateWithTTL(
        fetch,
        yield* timeout("secretsCacheSeconds"),
      );

      const values = cached.pipe(Effect.tapError(() => invalidate));

      const read = (name: string) =>
        Effect.gen(function* () {
          if (!settings.names.includes(name)) {
            return yield* Effect.fail(
              new SecretError({ message: `${name} is not listed in secrets.names.` }),
            );
          }

          const value = (yield* values).get(name);

          if (value === undefined) {
            return yield* Effect.fail(
              new SecretError({
                message: `${name} is missing or empty in the 1Password Environment.`,
              }),
            );
          }

          return value;
        });

      const readMapped = (name: string | undefined) =>
        name === undefined ? Effect.succeed(null) : read(name);

      return {
        names: settings.names,
        bash: Object.entries(settings.bash ?? {}).map(([name, entry]) => ({
          name,
          scheduled: entry.scheduled ?? false,
        })),
        read,
        readApiKey: (owner) => readMapped(settings.apiKeys?.[owner]),
        readGatewayToken: (token) => readMapped(settings.gatewayTokens?.[token]),
      } satisfies SecretOperations;
    }),
  );

export const SecretStoreLive = makeSecretStoreLive();
