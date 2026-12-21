import { decodeRow, decodeRows } from "@poppet/store";
import { Effect, Schema } from "effect";
import type { SqlClient } from "effect/sql";

import type { ApprovalState } from "#src/adapter";
import { operation } from "#src/records";

interface OpenApproval {
  readonly id: string;
  readonly adapter: string;
  readonly account: string;
  readonly conversationId: string;
  readonly parentId: string;
  readonly runId: string;
  readonly kind: "bash" | "mcp";
  readonly expiresAt: number;
}

const SavedApproval = Schema.Struct({
  id: Schema.String,
  conversationId: Schema.String,
  parentId: Schema.String,
  messageId: Schema.NullOr(Schema.String),
  state: Schema.Literals([
    "pending",
    "approved",
    "denied",
    "expired",
    "cancelled",
    "superseded",
    "unavailable",
  ]),
});

export type SavedApproval = typeof SavedApproval.Type;

export const approvalQueries = (sql: SqlClient.SqlClient) => ({
  openApproval: operation((approval: OpenApproval) =>
    sql`INSERT INTO gateway_approvals ${sql.insert({ ...approval, state: "pending" })}
      ON CONFLICT DO NOTHING`.pipe(Effect.asVoid),
  ),
  promptedApproval: operation((id: string, messageId: string) =>
    sql`UPDATE gateway_approvals SET message_id = ${messageId} WHERE id = ${id}`.pipe(
      Effect.asVoid,
    ),
  ),
  settleApproval: operation((id: string, state: ApprovalState) =>
    sql`UPDATE gateway_approvals SET state = ${state}
      WHERE id = ${id} AND state = 'pending'`.pipe(Effect.asVoid),
  ),
  approval: operation((id: string) =>
    sql`SELECT id, conversation_id, parent_id, message_id, state FROM gateway_approvals
      WHERE id = ${id}`.pipe(decodeRow(SavedApproval)),
  ),
  openPrompts: operation((adapter: string, account: string) =>
    sql`SELECT id, conversation_id, parent_id, message_id, state FROM gateway_approvals
      WHERE adapter = ${adapter} AND account = ${account} AND state = 'pending'`.pipe(
      decodeRows(SavedApproval),
    ),
  ),
  scheduledApprovals: operation((adapter: string, account: string) =>
    sql`SELECT id FROM approvals
      WHERE state = 'pending'
        AND json_extract(requester, '$.surface') = 'scheduled'
        AND json_extract(requester, '$.adapter') = ${adapter}
        AND json_extract(requester, '$.account') = ${account}
      ORDER BY created_at, id`.pipe(
      decodeRows(Schema.Struct({ id: Schema.String })),
      Effect.map((rows) => rows.map((row) => row.id)),
    ),
  ),
});
