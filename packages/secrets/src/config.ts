import { isAbsolute } from "node:path";

import { Config, ConfigProvider, Effect, Option, Schema } from "effect";

const SecretName = Schema.String.check(Schema.isPattern(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/));

const KeyOwner = Schema.String.check(
  Schema.isPattern(/^[a-z][a-z0-9-]{0,63}$/),
  Schema.makeFilter(
    (owner) => owner !== "onepassword" || "The 1Password token cannot come from 1Password itself.",
  ),
);

const TokenId = Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]{0,63}$/));

const EnvironmentId = Schema.String.check(Schema.isPattern(/^[a-z0-9]{26}$/));

const Executable = Schema.String.check(
  Schema.isMaxLength(1024),
  Schema.makeFilter((path) => isAbsolute(path) || "The op executable must be an absolute path."),
);

export const SecretsConfiguration = Schema.Struct({
  onePassword: Schema.Struct({
    environment: EnvironmentId,
    executable: Schema.optionalKey(Executable),
  }),
  names: Schema.Array(SecretName).check(
    Schema.isMaxLength(64),
    Schema.makeFilter(
      (names) => new Set(names).size === names.length || "Secret names must be unique.",
    ),
  ),
  apiKeys: Schema.optionalKey(Schema.Record(KeyOwner, SecretName)),
  gatewayTokens: Schema.optionalKey(Schema.Record(TokenId, SecretName)),
  bash: Schema.optionalKey(
    Schema.Record(SecretName, Schema.Struct({ scheduled: Schema.optionalKey(Schema.Boolean) })),
  ),
}).check(
  Schema.makeFilter(
    (settings) =>
      [
        ...Object.values(settings.apiKeys ?? {}),
        ...Object.values(settings.gatewayTokens ?? {}),
        ...Object.keys(settings.bash ?? {}),
      ].every((name) => settings.names.includes(name)) ||
      "Every secrets.apiKeys, secrets.gatewayTokens, and secrets.bash entry must name an entry in secrets.names.",
  ),
);

export type SecretsConfiguration = typeof SecretsConfiguration.Type;

/** The validated `secrets` section of config.json, or null when secrets are off. */
export const secretsConfiguration = Config.String("secrets").pipe(
  Config.option,
  Effect.flatMap(
    Option.match({
      onNone: () => Effect.succeed(null),
      onSome: (json) =>
        Schema.decodeUnknownEffect(Schema.fromJsonString(SecretsConfiguration), {
          onExcessProperty: "error",
        })(json),
    }),
  ),
  Effect.mapError(
    () =>
      new Config.ConfigError(
        new ConfigProvider.SourceError({
          message:
            "Invalid secrets in config.json. Set onePassword.environment to a 1Password Environment ID, an optional absolute onePassword.executable, up to 64 unique environment variable names, apiKeys that map a provider or jev, gatewayTokens that map a gateway token, to one of those names, and bash entries for names Bash may use. See docs/secrets.md.",
        }),
      ),
  ),
);
