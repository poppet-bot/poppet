import { timeZone, defaultReminderTime, quietHours, quietHoursEnd } from "@poppet/config";
import { listsSchema } from "@poppet/lists";
import { decodeRows, migrate, reportAs } from "@poppet/store";
import { DeliveryState, TaskDeliveries, TaskError, taskSchema } from "@poppet/tasks";
import { Clock, Context, Effect, Layer, Schema } from "effect";
import { SqlClient } from "effect/sql";

import { gatewaySchema, reminderDeliverySchema } from "#src/migrations";
import { approvalQueries } from "#src/queries/approvals";
import { deliveryQueries } from "#src/queries/deliveries";
import { inboxQueries } from "#src/queries/inbox";
import { namingQueries } from "#src/queries/naming";
import { reminderQueries } from "#src/queries/reminders";
import { scheduledQueries } from "#src/queries/scheduled";
import { gatewayRecords, operation } from "#src/records";

const repository = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const records = gatewayRecords(sql);

  const zone = (yield* timeZone) ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const checkInTime = yield* defaultReminderTime;
  yield* migrate(taskSchema);
  yield* migrate(gatewaySchema);
  yield* migrate(listsSchema);
  yield* migrate(reminderDeliverySchema);

  return {
    ...inboxQueries(sql, records),
    ...reminderQueries(sql, records, zone, checkInTime),
    ...scheduledQueries(sql, records),
    ...deliveryQueries(sql),
    ...approvalQueries(sql),
    ...namingQueries(sql, records),
    status: operation(() =>
      sql`SELECT
        (SELECT COUNT(*) FROM gateway_inbox WHERE state = 'queued') AS queued,
        (SELECT COUNT(*) FROM gateway_inbox WHERE state = 'executing') AS executing,
        (SELECT COUNT(*) FROM gateway_deliveries
          WHERE state IN ('pending', 'sending')) AS pending_delivery,
        (SELECT COUNT(*) FROM gateway_deliveries WHERE state = 'failed') AS failed_delivery,
        (SELECT COUNT(*) FROM gateway_deliveries WHERE state = 'uncertain') AS uncertain_delivery,
        (SELECT COUNT(*) FROM gateway_inbox WHERE state = 'failed') AS failed_requests`.pipe(
        decodeRows(
          Schema.Struct({
            queued: Schema.Natural,
            executing: Schema.Natural,
            pendingDelivery: Schema.Natural,
            failedDelivery: Schema.Natural,
            uncertainDelivery: Schema.Natural,
            failedRequests: Schema.Natural,
          }),
        ),
        Effect.flatMap((rows) =>
          rows[0] === undefined
            ? Effect.die(new Error("Gateway counts query returned no row."))
            : Effect.succeed(rows[0]),
        ),
      ),
    ),
  };
});

export class GatewayRepository extends Context.Service<
  GatewayRepository,
  Effect.Success<typeof repository>
>()("poppet/GatewayRepository") {}

export const GatewayRepositoryLive = Layer.effect(GatewayRepository, repository);

const Delivered = Schema.Struct({
  runId: Schema.String,
  position: Schema.Natural,
  state: DeliveryState,
  messageId: Schema.NullOr(Schema.String),
  attempts: Schema.Natural,
  retryAt: Schema.Number,
});

export const TaskDeliveriesLive = Layer.effect(
  TaskDeliveries,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const window = yield* quietHours;
    yield* migrate(gatewaySchema);

    return {
      forOccurrence: (occurrenceId: string) =>
        sql`SELECT i.run_id, d.position, d.state, d.message_id, d.attempts, d.retry_at
          FROM gateway_deliveries d JOIN gateway_inbox i ON i.id = d.inbox_id
          WHERE i.occurrence_id = ${occurrenceId} ORDER BY i.id, d.position`.pipe(
          decodeRows(Delivered),
          Effect.flatMap((rows) =>
            Clock.currentTimeMillis.pipe(
              Effect.map((now) =>
                rows.map(({ retryAt, ...row }) => ({
                  ...row,
                  heldUntil:
                    window === null || row.state !== "pending"
                      ? null
                      : quietHoursEnd(window, Math.max(now, retryAt)),
                })),
              ),
            ),
          ),
          reportAs(() => new TaskError({ message: "Could not read or update scheduled tasks." })),
        ),
    };
  }),
);
