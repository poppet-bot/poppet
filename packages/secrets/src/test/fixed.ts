import { Effect, Layer, Redacted } from "effect";

import { SecretError } from "#src/one-password";
import { SecretStore } from "#src/service";

/** A SecretStore holding fixed values, standing in for a 1Password Environment. */
export const fixedSecrets = (values: Readonly<Record<string, string>> = {}) =>
  Layer.succeed(SecretStore, {
    names: Object.keys(values),
    bash: [],
    read: (name) => {
      const value = values[name];

      return value === undefined
        ? Effect.fail(new SecretError({ message: `${name} is not listed in secrets.names.` }))
        : Effect.succeed(Redacted.make(value));
    },
    readApiKey: () => Effect.succeed(null),
    readGatewayToken: () => Effect.succeed(null),
  });
