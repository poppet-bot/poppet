import { SecretError, SecretStore } from "@poppet/secrets";
import { Effect, Layer, Redacted } from "effect";

/** A SecretStore holding fixed values, standing in for a 1Password Environment. */
export const fixedSecrets = (values: Readonly<Record<string, string>> = {}) =>
  Layer.succeed(SecretStore, {
    names: Object.keys(values),
    read: (name) => {
      const value = values[name];

      return value === undefined
        ? Effect.fail(new SecretError({ message: `${name} is not listed in secrets.names.` }))
        : Effect.succeed(Redacted.make(value));
    },
    readApiKey: () => Effect.succeed(null),
  });
