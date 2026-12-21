import { decodeRow } from "@poppet/store";
import type { DeliveryState } from "@poppet/tasks";
import { Effect, Schema } from "effect";
import type { SqlClient } from "effect/sql";

import { operation } from "#src/records";

const Delivery = Schema.Struct({
  inboxId: Schema.Natural,
  position: Schema.Natural,
  text: Schema.String,
  attempts: Schema.Natural,
  scheduled: Schema.BooleanFromBit,
});

export type Delivery = typeof Delivery.Type;

export const deliveryQueries = (sql: SqlClient.SqlClient) => ({
  nextDelivery: operation((adapter: string, account: string, now: number, quiet: boolean) =>
    sql`SELECT d.inbox_id, d.position, d.text, d.attempts,
        i.occurrence_id IS NOT NULL AS scheduled FROM gateway_deliveries d
      JOIN gateway_inbox i ON i.id = d.inbox_id
      WHERE i.adapter = ${adapter} AND i.account = ${account} AND d.state = 'pending'
        AND d.retry_at <= ${now}
        AND NOT EXISTS (SELECT 1 FROM gateway_deliveries earlier
          WHERE earlier.inbox_id = d.inbox_id AND earlier.position < d.position
            AND earlier.state != 'sent')
      ORDER BY ${quiet ? 1 : 0} AND i.occurrence_id IS NOT NULL, d.inbox_id, d.position
      LIMIT 1`.pipe(decodeRow(Delivery)),
  ),
  delivering: operation((entry: Delivery) =>
    sql`UPDATE gateway_deliveries SET state = 'sending'
      WHERE inbox_id = ${entry.inboxId} AND position = ${entry.position} AND state='pending' RETURNING position`.pipe(
      Effect.map((rows) => rows.length > 0),
    ),
  ),
  delivered: operation((entry: Delivery, messageId: string) =>
    sql`UPDATE gateway_deliveries SET state = 'sent', message_id = ${messageId}
      WHERE inbox_id = ${entry.inboxId} AND position = ${entry.position}`.pipe(Effect.asVoid),
  ),
  deliveryFailed: operation(
    (
      entry: Delivery,
      state: Extract<DeliveryState, "pending" | "failed" | "uncertain">,
      retryAt: number,
    ) =>
      sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`UPDATE gateway_deliveries SET state = ${state}, attempts = attempts + 1,
            retry_at = ${retryAt} WHERE inbox_id = ${entry.inboxId}
              AND position = ${entry.position}`;

          if (state === "failed" || state === "uncertain") {
            yield* sql`UPDATE gateway_deliveries SET state = 'failed'
              WHERE inbox_id = ${entry.inboxId} AND position > ${entry.position}
                AND state = 'pending'`;
          }
        }),
      ),
  ),
  recoverDelivery: operation((adapter: string, account: string) =>
    sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`UPDATE gateway_deliveries SET state = 'uncertain' WHERE state = 'sending'
          AND inbox_id IN (SELECT id FROM gateway_inbox
            WHERE adapter = ${adapter} AND account = ${account})`;
        yield* sql`UPDATE gateway_deliveries SET state = 'failed' WHERE state = 'pending'
          AND EXISTS (SELECT 1 FROM gateway_deliveries earlier
            WHERE earlier.inbox_id = gateway_deliveries.inbox_id
              AND earlier.position < gateway_deliveries.position
              AND earlier.state IN ('failed', 'uncertain'))
          AND inbox_id IN (SELECT id FROM gateway_inbox
            WHERE adapter = ${adapter} AND account = ${account})`;
      }),
    ),
  ),
  rejectScheduledDeliveries: operation((adapter: string, account: string) =>
    sql`UPDATE gateway_deliveries SET state = 'failed' WHERE state = 'pending' AND inbox_id IN (
      SELECT id FROM gateway_inbox WHERE adapter = ${adapter} AND occurrence_id IS NOT NULL
        AND (account != ${account} OR EXISTS (
          SELECT 1 FROM runs r WHERE r.id = gateway_inbox.run_id AND r.status != 'completed'
        ))
    )`.pipe(Effect.asVoid),
  ),
});
