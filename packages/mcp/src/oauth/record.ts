import { makeRecordStore, RecordStoreError } from "@poppet/credentials/records";
import { ProviderEnvironment } from "@poppet/provider";
import { Context, Effect, Layer, Option, Schema } from "effect";
import type { Types } from "effect";

import type { MCPHTTPServer, MCPOAuth } from "#src/config";

export type MCPOAuthServer = MCPHTTPServer & { readonly oauth: MCPOAuth };

export const isOAuthServer = (server: MCPHTTPServer): server is MCPOAuthServer =>
  server.oauth !== undefined;

const SavedSignIn = Schema.Struct({
  url: Schema.String,
  client: Schema.optionalKey(Schema.JsonObject),
  tokens: Schema.optionalKey(Schema.JsonObject),
  tokensSavedAt: Schema.optionalKey(Schema.Number),
  discovery: Schema.optionalKey(Schema.JsonObject),
  refreshLease: Schema.optionalKey(Schema.Struct({ id: Schema.String, expiresAt: Schema.Number })),
});

export type SavedSignIn = typeof SavedSignIn.Type;

export type Working = Types.Mutable<SavedSignIn>;

const recordName = (id: string) => `mcp-oauth-${id}`;

const decode = (id: string, value: Schema.Json | null) =>
  value === null
    ? Effect.succeed(null)
    : Schema.decodeUnknownEffect(SavedSignIn, { onExcessProperty: "error" })(value).pipe(
        Effect.mapError(
          () =>
            new RecordStoreError({
              message: `Cannot read Poppet's protected sign-in for MCP ${id}.`,
            }),
        ),
      );

export class MCPSignIns extends Context.Service<
  MCPSignIns,
  {
    readonly read: (id: string) => Effect.Effect<SavedSignIn | null, RecordStoreError>;
    readonly update: <E>(
      id: string,
      change: (current: SavedSignIn | null) => Effect.Effect<SavedSignIn | null, E>,
    ) => Effect.Effect<void, E | RecordStoreError>;
  }
>()("poppet/MCPSignIns") {}

export const MCPSignInsLive = Layer.effect(
  MCPSignIns,
  Effect.gen(function* () {
    const { dataDirectory } = yield* ProviderEnvironment;
    const records = makeRecordStore(dataDirectory);

    return {
      read: (id) => records.read(recordName(id)).pipe(Effect.flatMap((value) => decode(id, value))),
      update: (id, change) =>
        records
          .update(recordName(id), (current) =>
            decode(id, current).pipe(
              Effect.flatMap(change),
              Effect.map((next) => (next === null ? null : Schema.encodeSync(SavedSignIn)(next))),
            ),
          )
          .pipe(Effect.asVoid),
    };
  }),
);

const AccessToken = Schema.Struct({
  access_token: Schema.String,
  refresh_token: Schema.optionalKey(Schema.String),
});

export const accessToken = (record: Working | SavedSignIn | null) =>
  record?.tokens === undefined
    ? null
    : Option.getOrNull(Schema.decodeUnknownOption(AccessToken)(record.tokens));

export const tokenForServer = (saved: SavedSignIn | null, config: MCPOAuthServer) =>
  saved?.url === config.url ? accessToken(saved) : null;
