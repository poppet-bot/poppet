import { randomUUID } from "node:crypto";

import { answerReminder } from "@poppet/lists";
import { DeliveryDestination, decodeRows } from "@poppet/store";
import { Clock, Effect, Schema } from "effect";
import type { SqlClient } from "effect/sql";

import type { IncomingMessage } from "#src/adapter";
import { operation } from "#src/records";
import type { GatewayRecords } from "#src/records";

export const reminderQueries = (
  sql: SqlClient.SqlClient,
  { insertDeliveries }: GatewayRecords,
  zone: string,
  checkInTime: string,
) => ({
  dueReminders: operation((adapter: string, now: number) =>
    sql`
      SELECT r.delivery_key,i.title,i.status,i.waiting_for,i.version,r.destination FROM list_reminders r
      JOIN list_items i ON i.id=r.item_id
      WHERE r.state='pending' AND r.at<=${now} AND json_extract(r.destination,'$.adapter')=${adapter}
      ORDER BY r.at,r.id LIMIT 64`.pipe(
      decodeRows(
        Schema.Struct({
          deliveryKey: Schema.String,
          status: Schema.String,
          waitingFor: Schema.NullOr(Schema.String),
          version: Schema.Int,
          title: Schema.String,
          destination: Schema.fromJsonString(DeliveryDestination),
        }),
      ),
    ),
  ),
  reminderTargets: operation((adapter: string, account: string, message: IncomingMessage) =>
    sql`SELECT i.run_id,i.conversation_id,json_extract(i.payload,'$.parentId') AS parent_id,
      json_extract(i.payload,'$.senderId') AS sender_id,json_extract(i.payload,'$.scopeId') AS scope_id
      FROM gateway_deliveries d JOIN gateway_inbox i ON d.inbox_id=i.id
      WHERE d.message_id=${message.replyTo ?? null} AND d.state='sent'
      AND i.adapter=${adapter} AND i.account=${account} AND i.run_id LIKE 'reminder:%'  LIMIT 2`.pipe(
      decodeRows(
        Schema.Struct({
          runId: Schema.String,
          conversationId: Schema.String,
          parentId: Schema.String,
          senderId: Schema.String,
          scopeId: Schema.String,
        }),
      ),
    ),
  ),
  replyToReminder: operation(
    (
      adapter: string,
      account: string,
      message: IncomingMessage,
      conversation: string,
      deliveryKey: string,
      split: (text: string) => ReadonlyArray<string>,
    ) =>
      sql.withTransaction(
        Effect.gen(function* () {
          const [entry] = yield* sql<{ id: number }>`INSERT INTO gateway_inbox ${sql.insert({
            adapter,
            account,
            externalId: message.messageId,
            payload: JSON.stringify(message),
            conversationId: conversation,
            runId: randomUUID(),
            state: "completed",
          })} ON CONFLICT DO NOTHING RETURNING id`;

          if (!entry) {
            return;
          }

          const text = yield* answerReminder(
            sql,
            deliveryKey,
            message.attachments?.length ? "" : message.text,
            yield* Clock.currentTimeMillis,
            zone,
            checkInTime,
          );

          yield* insertDeliveries(entry.id, split(text), "pending");
        }),
      ),
  ),
});
