import { StoreError, decodeRow, reportAs } from "@poppet/store";
import { Array, Effect, Schema } from "effect";
import type { SqlClient } from "effect/sql";

import { GatewayError, IncomingMessage } from "#src/adapter";

const InboxState = Schema.Literals([
  "queued",
  "executing",
  "waiting",
  "completed",
  "cancelled",
  "failed",
]);

export type InboxState = typeof InboxState.Type;

export const Inbox = Schema.Struct({
  id: Schema.Natural,
  adapter: Schema.String,
  account: Schema.String,
  message: Schema.fromJsonString(IncomingMessage),
  conversationId: Schema.NullOr(Schema.String),
  sessionId: Schema.NullOr(Schema.String),
  runId: Schema.String,
  state: InboxState,
  attempts: Schema.Natural,
});

export type Inbox = typeof Inbox.Type;

const gatewayFailure = (cause: unknown) =>
  cause instanceof GatewayError
    ? cause
    : new StoreError({ reason: "storage", message: "Cannot read or write messaging records." });

export const operation =
  <Args extends ReadonlyArray<unknown>, A, E, R>(run: (...args: Args) => Effect.Effect<A, E, R>) =>
  (...args: Args) =>
    run(...args).pipe(reportAs(gatewayFailure));

/** Row reads and delivery inserts that several groups of queries share. */
export const gatewayRecords = (sql: SqlClient.SqlClient) => {
  const inbox = sql`SELECT id, adapter, account, payload AS message, conversation_id, session_id,
    run_id, state, attempts FROM gateway_inbox`;

  const item = (id: number) =>
    sql`${inbox} WHERE id = ${id}`.pipe(
      decodeRow(Inbox),
      Effect.flatMap((row) =>
        row === null
          ? Effect.fail(new StoreError({ reason: "storage", message: "Missing messaging request" }))
          : Effect.succeed(row),
      ),
    );

  const binding = (adapter: string, account: string, scope: string, conversation: string) =>
    sql`SELECT session_id FROM gateway_bindings WHERE adapter = ${adapter} AND account = ${account}
      AND scope_id = ${scope} AND conversation_id = ${conversation}`.pipe(
      decodeRow(Schema.Struct({ sessionId: Schema.String })),
      Effect.map((row) => row?.sessionId ?? null),
    );

  const insertDeliveries = (
    inboxId: number,
    chunks: ReadonlyArray<string>,
    state: "pending" | "failed",
    ignoreExisting = false,
  ) =>
    Array.isReadonlyArrayNonEmpty(chunks)
      ? sql`INSERT INTO gateway_deliveries ${sql.insert(
          Array.map(chunks, (text, position) => ({ inboxId, position, text, state })),
        )} ${sql.literal(ignoreExisting ? "ON CONFLICT DO NOTHING" : "")}`.pipe(Effect.asVoid)
      : Effect.void;

  return { inbox, item, binding, insertDeliveries };
};

export type GatewayRecords = ReturnType<typeof gatewayRecords>;
