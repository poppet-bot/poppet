import { mkdir } from "node:fs/promises";
import { join } from "node:path";

import { readConfigFile, updateConfigFile } from "@poppet/config";
import { acquireOwnerLock } from "@poppet/credentials/lock";
import { protectedFiles } from "@poppet/credentials/records";
import { Effect, Layer, Redacted, Schema } from "effect";

import { GatewayError } from "#src/adapter";
import type { GatewayAdapter } from "#src/adapter";
import { GatewayEnvironment } from "#src/registration";

const settingsError = () =>
  new GatewayError({
    reason: "configuration",
    message: "Cannot read or write protected gateway settings.",
  });

const filesFor = (dataDirectory: string, adapter: string) =>
  Effect.gen(function* () {
    if (!/^[a-z][a-z0-9-]{0,63}$/.test(adapter)) {
      return yield* Effect.fail(settingsError());
    }

    return protectedFiles(join(dataDirectory, "channels"), settingsError, 16_384);
  });

export const loadGatewaySettings = (dataDirectory: string, adapter: string) =>
  filesFor(dataDirectory, adapter).pipe(Effect.flatMap((files) => files.read(adapter)));

export const saveGatewaySettings = (
  dataDirectory: string,
  adapter: string,
  contents: string | null,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      if (contents !== null && Buffer.byteLength(contents) > 16_384) {
        return yield* Effect.fail(settingsError());
      }

      const files = yield* filesFor(dataDirectory, adapter);

      yield* files.lock(adapter).pipe(Effect.mapError(settingsError));
      yield* files.write(adapter, contents);
    }),
  ).pipe(Effect.uninterruptible);

/** Maps settings fields to token IDs that the host may keep in a secret store. */
type TokenFields = Readonly<Record<string, string>>;

type Tokens = Readonly<Record<string, string>>;

const readTokens = (fields: TokenFields) =>
  Effect.gen(function* () {
    const { readSecret } = yield* GatewayEnvironment;
    const tokens: Record<string, string> = {};

    for (const [field, id] of Object.entries(fields)) {
      const value = readSecret === undefined ? null : yield* readSecret(id);

      if (value !== null) {
        tokens[field] = Redacted.value(value);
      }
    }

    return tokens;
  });

const makeLoader =
  <A, R>(
    label: string,
    fields: TokenFields,
    load: (dataDirectory: string, tokens: Tokens) => Effect.Effect<A | null, GatewayError, R>,
  ) =>
  (
    createLayer: (
      settings: A,
      dataDirectory: string,
    ) => Promise<Layer.Layer<GatewayAdapter, GatewayError>>,
  ) =>
    Effect.gen(function* () {
      const { dataDirectory } = yield* GatewayEnvironment;
      const settings = yield* load(dataDirectory, yield* readTokens(fields));

      if (settings === null) {
        return null;
      }

      return Layer.unwrap(
        Effect.tryPromise({
          try: () => createLayer(settings, dataDirectory),
          catch: () =>
            new GatewayError({
              reason: "configuration",
              message: `Cannot load ${label} gateway adapter.`,
            }),
        }),
      );
    });

const JsonObject = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown));

/**
 * `fields` names the settings fields that hold tokens. When the worker loads the
 * gateway, a token the host maps to a secret replaces the saved one.
 */
export const gatewaySettings = <S extends Schema.Top>(
  adapter: string,
  label: string,
  schema: S,
  fields: TokenFields = {},
) => {
  const SavedSettings = Schema.fromJsonString(schema);

  const failure = () =>
    new GatewayError({
      reason: "configuration",
      message: `Cannot read or write protected ${label} settings. Run gateway ${adapter} setup again.`,
    });

  /** With `fileOptional`, tokens alone stand in for a missing file when every field is mapped. */
  const load = (dataDirectory: string, tokens: Tokens = {}, fileOptional = false) =>
    Effect.gen(function* () {
      const contents = yield* loadGatewaySettings(dataDirectory, adapter);
      const complete = Object.keys(fields).every((field) => field in tokens);

      if (contents === null && !(fileOptional && complete && Object.keys(fields).length > 0)) {
        return null;
      }

      const saved =
        contents === null ? {} : yield* Schema.decodeUnknownEffect(JsonObject)(contents);

      return yield* Schema.decodeUnknownEffect(schema, { onExcessProperty: "error" })({
        ...saved,
        ...tokens,
      });
    }).pipe(Effect.mapError(failure));

  return {
    load: (dataDirectory: string) => load(dataDirectory),
    loader: makeLoader(label, fields, load),
    loadWithTokens: load,
    save: (dataDirectory: string, settings: S["Type"]) =>
      Schema.encodeEffect(SavedSettings)(settings).pipe(
        Effect.flatMap((contents) => saveGatewaySettings(dataDirectory, adapter, contents)),
        Effect.mapError(failure),
      ),
    remove: (dataDirectory: string) =>
      saveGatewaySettings(dataDirectory, adapter, null).pipe(Effect.mapError(failure)),
  };
};

export const configuredGatewaySettings = <
  K extends "discord" | "slack",
  P extends Schema.Top & { readonly Type: object },
  C extends Schema.Top & { readonly Type: object },
>(
  adapter: K,
  label: string,
  policySchema: P,
  credentialSchema: C,
  fields: TokenFields = {},
) => {
  const credentials = gatewaySettings(adapter, label, credentialSchema, fields);

  const failure = () =>
    new GatewayError({
      reason: "configuration",
      message: `Cannot load ${label} configuration or credentials. Check config.json and run gateway ${adapter} setup again.`,
    });

  const load = (directory: string, tokens: Tokens = {}) =>
    Effect.gen(function* () {
      const saved = yield* credentials.loadWithTokens(directory, tokens, true);

      if (saved === null) {
        return null;
      }

      const { file } = yield* readConfigFile(directory);

      if (file[adapter] === undefined) {
        return null;
      }

      const policy = yield* Schema.decodeUnknownEffect(policySchema)(file[adapter]);

      return { ...policy, ...saved };
    }).pipe(Effect.mapError(failure));

  return {
    save: (directory: string, settings: P["Type"] & C["Type"]) =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* Effect.tryPromise({
            try: () => mkdir(directory, { recursive: true, mode: 0o700 }),
            catch: failure,
          });
          yield* acquireOwnerLock(join(directory, `${adapter}-config.lock`));
          const policy = yield* Schema.decodeUnknownEffect(policySchema)(settings);
          yield* readConfigFile(directory);
          yield* credentials.save(directory, settings);
          yield* updateConfigFile(directory, (file) => ({ ...file, [adapter]: policy }));
        }),
      ).pipe(Effect.mapError(failure), Effect.uninterruptible),
    remove: (directory: string) =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* acquireOwnerLock(join(directory, `${adapter}-config.lock`));
          yield* updateConfigFile(directory, ({ [adapter]: _removed, ...file }) => file);
          yield* credentials.remove(directory);
        }),
      ).pipe(Effect.mapError(failure), Effect.uninterruptible),
    load: (directory: string) => load(directory),
    loader: makeLoader(label, fields, load),
  };
};
