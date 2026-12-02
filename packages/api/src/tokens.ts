import { createHash, randomBytes } from "node:crypto";

import { decodeRow, decodeRows, migrate } from "@poppet/store";
import { Clock, Context, Data, Effect, Layer, Schema } from "effect";
import { SqlClient } from "effect/sql";

import { webSchema } from "#src/chat";

export class ApiTokenError extends Data.TaggedError("ApiTokenError")<{
  readonly message: string;
}> {}

export const TokenName = Schema.String.check(
  Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,63}$/, {
    message: "Use 1 to 64 lowercase letters, digits, and hyphens, starting with a letter or digit.",
  }),
);

export const TokenCommand = Schema.Union([
  Schema.Struct({ action: Schema.Literal("create"), name: TokenName }),
  Schema.Struct({ action: Schema.Literal("list") }),
  Schema.Struct({ action: Schema.Literal("revoke"), name: TokenName }),
]);

export type TokenCommand = typeof TokenCommand.Type;

export const SavedToken = Schema.Struct({
  name: Schema.String,
  createdAt: Schema.Int,
  lastUsedAt: Schema.NullOr(Schema.Int),
});

export type SavedToken = typeof SavedToken.Type;

export const CreatedToken = Schema.Struct({
  name: Schema.String,
  token: Schema.String,
  createdAt: Schema.Int,
});

export type CreatedToken = typeof CreatedToken.Type;

export const RevokedToken = Schema.Struct({ name: Schema.String });

const tokenPrefix = "poppet_";

// Tokens carry 256 random bits, so a plain SHA-256 is enough to keep them out of the database.
const tokenHash = (token: string) => createHash("sha256").update(token).digest("hex");

// Record use at most once a minute, so busy clients do not write on every request.
const lastUsedInterval = 60_000;

const tokenTable = Effect.gen(function* () {
  yield* migrate(webSchema);

  return yield* SqlClient.SqlClient;
});

/** Creates a token. The result is the only place the token appears, because only its hash is saved. */
export const createToken = (name: string) =>
  Effect.gen(function* () {
    const sql = yield* tokenTable;
    const token = `${tokenPrefix}${randomBytes(32).toString("base64url")}`;
    const createdAt = yield* Clock.currentTimeMillis;

    const inserted = yield* sql<{ readonly name: string }>`INSERT INTO api_tokens
      (name, token_hash, created_at) VALUES (${name}, ${tokenHash(token)}, ${createdAt})
      ON CONFLICT(name) DO NOTHING RETURNING name`;

    if (inserted.length === 0) {
      return yield* new ApiTokenError({
        message: `An API token named ${name} already exists. Revoke it first.`,
      });
    }

    return { name, token, createdAt } satisfies CreatedToken;
  });

export const listTokens = tokenTable.pipe(
  Effect.flatMap((sql) =>
    sql`SELECT name, created_at, last_used_at FROM api_tokens ORDER BY name`.pipe(
      decodeRows(SavedToken),
    ),
  ),
);

export const revokeToken = (name: string) =>
  Effect.gen(function* () {
    const sql = yield* tokenTable;

    const [removed] = yield* sql<{
      readonly name: string;
    }>`DELETE FROM api_tokens WHERE name = ${name} RETURNING name`;

    if (!removed) {
      return yield* new ApiTokenError({ message: `No API token is named ${name}.` });
    }

    return { name: removed.name };
  });

/** Runs a token command. Commands run in the worker when it owns the store. */
export const manageTokens = (command: TokenCommand) =>
  Effect.gen(function* () {
    if (command.action === "create") {
      return yield* createToken(command.name);
    }

    if (command.action === "revoke") {
      return yield* revokeToken(command.name);
    }

    return yield* listTokens;
  });

const makeApiTokens = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* migrate(webSchema);

  /** Returns the token's name, or null when the token is unknown or revoked. */
  const verify = (token: string) =>
    Effect.gen(function* () {
      if (!token.startsWith(tokenPrefix)) {
        return null;
      }

      const saved = yield* sql`SELECT name, created_at, last_used_at FROM api_tokens
        WHERE token_hash = ${tokenHash(token)}`.pipe(decodeRow(SavedToken));

      if (!saved) {
        return null;
      }

      const now = yield* Clock.currentTimeMillis;

      if (saved.lastUsedAt === null || now - saved.lastUsedAt >= lastUsedInterval) {
        yield* sql`UPDATE api_tokens SET last_used_at = ${now} WHERE name = ${saved.name}`;
      }

      return saved.name;
    });

  return { verify };
});

export class ApiTokens extends Context.Service<ApiTokens, Effect.Success<typeof makeApiTokens>>()(
  "poppet/ApiTokens",
) {}

export const ApiTokensLive = Layer.effect(ApiTokens, makeApiTokens);
