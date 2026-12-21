import { DeliveryDestination, decodeRow, decodeRows } from "@poppet/store";
import { Effect, Schema } from "effect";
import type { SqlClient } from "effect/sql";

import type { IncomingMessage } from "#src/adapter";
import { operation } from "#src/records";
import type { GatewayRecords } from "#src/records";

export const scheduledQueries = (
  sql: SqlClient.SqlClient,
  { insertDeliveries }: GatewayRecords,
) => ({
  scheduled: operation((adapter: string) =>
    sql`SELECT o.id, o.run_id, o.destination FROM job_occurrences o
      WHERE o.status = 'completed' AND o.run_id IS NOT NULL
        AND json_extract(o.destination, '$.adapter') = ${adapter}
        AND NOT EXISTS (SELECT 1 FROM gateway_inbox i
          WHERE i.occurrence_id = o.id AND i.run_id = o.run_id)
      ORDER BY o.scheduled_at, o.id LIMIT 64`.pipe(
      decodeRows(
        Schema.Struct({
          id: Schema.String,
          runId: Schema.String,
          destination: Schema.fromJsonString(DeliveryDestination),
        }),
      ),
    ),
  ),
  failedScheduled: operation((adapter: string, since: number) =>
    sql`SELECT o.id, o.job_id, o.destination, json_extract(o.definition, '$.name') AS name,
        'notice:' || o.id || ':' || o.finished_at AS notice_id,
        CASE WHEN o.run_id IS NULL THEN 'before-start' ELSE COALESCE(
          (SELECT r.failure_reason FROM runs r WHERE r.id = o.run_id), 'unknown') END AS reason,
        COALESCE((SELECT p.status = 'failed' FROM job_occurrences p
          WHERE p.job_id = o.job_id AND p.finished_at IS NOT NULL
            AND (p.finished_at, p.rowid) < (o.finished_at, o.rowid)
          ORDER BY p.finished_at DESC, p.rowid DESC LIMIT 1), 0) AS repeated
      FROM job_occurrences o
      WHERE o.status = 'failed' AND o.finished_at >= ${since}
        AND json_extract(o.destination, '$.adapter') = ${adapter}
        AND NOT EXISTS (SELECT 1 FROM gateway_inbox i WHERE i.occurrence_id = o.id
          AND i.run_id = 'notice:' || o.id || ':' || o.finished_at)
      ORDER BY o.finished_at, o.rowid LIMIT 64`.pipe(
      decodeRows(
        Schema.Struct({
          id: Schema.String,
          jobId: Schema.String,
          destination: Schema.fromJsonString(DeliveryDestination),
          name: Schema.String,
          noticeId: Schema.String,
          reason: Schema.String,
          repeated: Schema.BooleanFromBit,
        }),
      ),
    ),
  ),
  scheduleResult: operation(
    (
      id: string,
      runId: string,
      destination: DeliveryDestination,
      chunks: ReadonlyArray<string>,
      enabled: boolean,
      itemVersion?: number,
    ) =>
      sql.withTransaction(
        Effect.gen(function* () {
          if (itemVersion !== undefined) {
            const claimed =
              yield* sql`UPDATE list_reminders SET item_version=${itemVersion},state=${enabled ? "queued" : "failed"}
                WHERE delivery_key=${runId} AND state='pending' AND item_id IN (SELECT id FROM list_items WHERE version=${itemVersion}) RETURNING id`;

            if (claimed.length === 0) {
              return;
            }
          }

          const message: IncomingMessage = {
            messageId: `task-${id}-${runId}`,
            senderId: destination.ownerId,
            scopeId: destination.scopeId,
            parentId: destination.parentId,
            conversationId: destination.conversationId,
            text: "",
            mentioned: false,
          };

          const inserted = yield* sql`INSERT INTO gateway_inbox ${sql.insert({
            adapter: destination.adapter,
            account: destination.account,
            externalId: message.messageId,
            payload: JSON.stringify(message),
            conversationId: destination.conversationId,
            runId,
            state: "completed",
            occurrenceId: id,
          })} ON CONFLICT DO NOTHING RETURNING id`.pipe(
            decodeRow(Schema.Struct({ id: Schema.Natural })),
          );

          if (inserted === null) {
            return;
          }

          yield* insertDeliveries(inserted.id, chunks, enabled ? "pending" : "failed");
        }),
      ),
  ),
});
