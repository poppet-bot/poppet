import { decodeRow, decodeRows } from "@poppet/store";
import { Effect, Schema } from "effect";
import type { SqlClient } from "effect/sql";

import { Inbox, operation } from "#src/records";
import type { GatewayRecords } from "#src/records";

interface BindingKey {
  readonly adapter: string;
  readonly account: string;
  readonly scope: string;
  readonly conversation: string;
  readonly session: string;
}

const Binding = Schema.Struct({
  sessionId: Schema.String,
  managedName: Schema.NullOr(Schema.String),
  syncedTitle: Schema.NullOr(Schema.String),
  pendingName: Schema.NullOr(Schema.String),
  namingDisabled: Schema.BooleanFromBit,
  creationMessageId: Schema.NullOr(Schema.String),
});

export const namingQueries = (sql: SqlClient.SqlClient, { inbox }: GatewayRecords) => ({
  namedBinding: operation((adapter: string, account: string, scope: string, conversation: string) =>
    sql`SELECT session_id, managed_name, synced_title, pending_name, naming_disabled,
    creation_message_id FROM gateway_bindings
    WHERE adapter = ${adapter} AND account = ${account}
      AND scope_id = ${scope} AND conversation_id = ${conversation}`.pipe(decodeRow(Binding)),
  ),
  namingEntry: operation((adapter: string, account: string, scope: string, conversation: string) =>
    sql`${inbox} WHERE adapter = ${adapter} AND account = ${account}
      AND json_extract(payload, '$.scopeId') = ${scope} AND conversation_id = ${conversation}
      AND session_id IS NOT NULL ORDER BY id LIMIT 1`.pipe(decodeRow(Inbox)),
  ),
  nameAttempted: operation((key: BindingKey, title: string | null) =>
    sql`UPDATE gateway_bindings SET synced_title = ${title}
      WHERE adapter = ${key.adapter} AND account = ${key.account} AND scope_id = ${key.scope}
        AND conversation_id = ${key.conversation} AND session_id = ${key.session}`.pipe(
      Effect.asVoid,
    ),
  ),
  namePending: operation(
    ({ adapter, account, scope, conversation, session }: BindingKey, name: string) =>
      sql`UPDATE gateway_bindings SET pending_name = ${name} WHERE adapter = ${adapter}
      AND account = ${account} AND scope_id = ${scope} AND conversation_id = ${conversation} AND naming_disabled = 0
      AND session_id = ${session} RETURNING 1`.pipe(Effect.map((rows) => rows.length === 1)),
  ),
  nameConfirmed: operation(
    ({ adapter, account, scope, conversation, session }: BindingKey, name: string) =>
      sql`UPDATE gateway_bindings SET managed_name = ${name}, pending_name = NULL
      WHERE adapter = ${adapter} AND account = ${account} AND scope_id = ${scope} AND conversation_id = ${conversation}
        AND naming_disabled = 0 AND session_id = ${session}`.pipe(Effect.asVoid),
  ),
  clearPendingName: operation(({ adapter, account, scope, conversation, session }: BindingKey) =>
    sql`UPDATE gateway_bindings SET pending_name = NULL
      WHERE adapter = ${adapter} AND account = ${account} AND scope_id = ${scope} AND conversation_id = ${conversation}
        AND session_id = ${session}`.pipe(Effect.asVoid),
  ),
  disableNaming: operation(({ adapter, account, scope, conversation, session }: BindingKey) =>
    sql`UPDATE gateway_bindings SET naming_disabled = 1, pending_name = NULL
      WHERE adapter = ${adapter} AND account = ${account} AND scope_id = ${scope} AND conversation_id = ${conversation}
        AND session_id = ${session}`.pipe(Effect.asVoid),
  ),
  namingEntries: operation((adapter: string, account: string, scopeId: string, ownerId: string) =>
    sql`${inbox} WHERE adapter = ${adapter} AND account = ${account}
      AND json_extract(payload, '$.scopeId') = ${scopeId}
      AND json_extract(payload, '$.senderId') = ${ownerId}
      AND session_id IS NOT NULL AND state = 'completed'
      AND id = (SELECT MIN(first.id) FROM gateway_inbox first
        WHERE first.session_id = gateway_inbox.session_id AND first.state = 'completed'
          AND EXISTS (SELECT 1 FROM runs r WHERE r.id = first.run_id AND r.status = 'completed'))
      AND EXISTS (SELECT 1 FROM runs r WHERE r.id = gateway_inbox.run_id AND r.status = 'completed')
      AND EXISTS (SELECT 1 FROM gateway_deliveries d WHERE d.inbox_id = gateway_inbox.id)
      AND NOT EXISTS (SELECT 1 FROM gateway_deliveries d
        WHERE d.inbox_id = gateway_inbox.id AND d.state != 'sent')
      AND (EXISTS (SELECT 1 FROM sessions s WHERE s.id = gateway_inbox.session_id
          AND s.title_source = 'fallback' AND s.title_attempted = 0)
        OR EXISTS (SELECT 1 FROM gateway_bindings b JOIN sessions s ON s.id = b.session_id
          WHERE b.session_id = gateway_inbox.session_id AND b.managed_name IS NOT NULL
            AND b.naming_disabled = 0
            AND (b.pending_name IS NOT NULL OR b.synced_title IS NOT s.title)))
      ORDER BY id`.pipe(decodeRows(Inbox)),
  ),
});
