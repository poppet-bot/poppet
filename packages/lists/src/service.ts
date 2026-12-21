import { defaultReminderTime, timeZone } from "@poppet/config";
import type { DeliveryDestination } from "@poppet/store";
import { decodeRows, migrate, StoreError } from "@poppet/store";
import { Clock, DateTime, Match, Context, Effect, Layer, Schema } from "effect";
import { SqlClient } from "effect/sql";

import { listsSchema } from "#src/migrations";
import { reminders } from "#src/reminders";
import { Item, List, ListCommand } from "#src/schema";
import type { Result, ListSnapshot } from "#src/schema";

export class Lists extends Context.Service<
  Lists,
  {
    snapshot: Effect.Effect<typeof ListSnapshot.Type, StoreError>;
    run: (
      command: ListCommand,
      destination?: DeliveryDestination | null,
    ) => Effect.Effect<typeof Result.Type, StoreError>;
  }
>()("poppet/Lists") {}

const fail = (message: string) =>
  Effect.fail(new StoreError({ reason: "invalid-request", message }));

const page = <A extends { id: number }>(rows: ReadonlyArray<A>) => ({
  rows: rows.slice(0, 25),
  next: rows.length > 25 ? (rows[24]?.id ?? null) : null,
});

export const ListsLive = Layer.effect(
  Lists,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* migrate(listsSchema);
    const zone = yield* timeZone;
    const defaultTime = yield* defaultReminderTime;

    const localZone = zone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;

    const items = sql`SELECT i.*,l.name AS list,
      (SELECT min(at) FROM list_reminders r WHERE r.item_id=i.id
        AND r.state IN ('pending','queued','sending')) AS next_check_in FROM list_items i JOIN lists l ON i.list_id=l.id`;

    const briefing = (command: Extract<ListCommand, { action: "briefing" }>, now: number) =>
      Effect.gen(function* () {
        const current = DateTime.makeZonedUnsafe(now, { timeZone: localZone });
        const localDate = DateTime.formatIsoDate(current);
        const weekly = command.mode === "weekly";
        const end = DateTime.add(DateTime.startOf(current, "day"), { days: weekly ? 7 : 1 });
        const cutoff = DateTime.toEpochMillis(DateTime.subtract(current, { days: 14 }));

        const until = DateTime.toEpochMillis(end);

        const rows = yield* sql`WITH active AS (
          ${items} WHERE i.status IN ('open','waiting') AND l.archived_at IS NULL
            AND i.id > ${command.after ?? 0}
        ), grouped AS (
          SELECT *, CASE
            WHEN due < ${localDate} THEN 'overdue'
            WHEN due = ${localDate} THEN 'today'
            WHEN status = 'waiting' AND (${weekly ? 1 : 0} OR next_check_in IS NULL
              OR next_check_in < ${until}) THEN 'waiting'
            WHEN due < ${DateTime.formatIsoDate(end)} OR next_check_in < ${until} THEN 'upcoming'
            WHEN ${weekly ? 1 : 0} AND status = 'open' AND updated_at <= ${cutoff} THEN 'neglected'
          END AS section FROM active
        ) SELECT * FROM grouped WHERE section IS NOT NULL ORDER BY id LIMIT 26`.pipe(
          decodeRows(Item),
        );

        return { ...page(rows), localDate, timeZone: localZone };
      });

    const find = (name: string) =>
      sql`SELECT * FROM lists WHERE name=${name}`.pipe(
        decodeRows(List),
        Effect.map((rows) => rows[0]),
      );

    const queryItems = (c: Extract<ListCommand, { action: "query" }>, now: number) =>
      Effect.gen(function* () {
        const today = DateTime.formatIsoDate(
          DateTime.makeZonedUnsafe(now, { timeZone: localZone }),
        );

        const state = c.status ?? (c.completedOn ? "done" : "open");
        const filters = [sql`l.archived_at IS NULL`, sql`i.id > ${c.after ?? 0}`];

        if (c.list) {
          filters.push(sql`l.name=${c.list}`);
        }

        if (c.priority) {
          filters.push(sql`i.priority=${c.priority}`);
        }

        if (state !== "all") {
          filters.push(sql`i.status=${state}`);
        }

        if (c.search) {
          filters.push(
            sql`instr(lower(i.title || ' ' || coalesce(i.notes,'') || ' ' || coalesce(i.waiting_for,'')),lower(${c.search}))>0`,
          );
        }

        if (c.when === "today") {
          filters.push(sql`i.due=${today}`);
        }

        if (c.when === "overdue") {
          filters.push(sql`i.due < ${today} AND i.status IN ('open','waiting')`);
        }

        if (c.from) {
          filters.push(sql`i.due >= ${c.from}`);
        }

        if (c.to) {
          filters.push(sql`i.due <= ${c.to}`);
        }

        if (c.completedOn) {
          const start = DateTime.makeZonedUnsafe(c.completedOn, {
            timeZone: localZone,
            adjustForTimeZone: true,
          });

          const end = DateTime.add(start, { days: 1 });
          filters.push(
            sql`i.completed_at >= ${DateTime.toEpochMillis(start)} AND i.completed_at < ${DateTime.toEpochMillis(end)}`,
          );
        }

        return page(
          yield* sql`${items} WHERE ${sql.and(filters)} ORDER BY i.id LIMIT 26`.pipe(
            decodeRows(Item),
          ),
        );
      });

    const changeList = (c: Extract<ListCommand, { name: string }>, now: number) =>
      Effect.gen(function* () {
        const current = yield* find(c.name);

        if (c.action !== "create" && !current) {
          return yield* fail("List not found.");
        }

        if (current?.id === 1) {
          return yield* fail("Inbox is reserved.");
        }

        if (c.action === "create" || c.action === "rename") {
          const name = "newName" in c ? c.newName : c.name;
          const existing = yield* find(name);

          if (existing && (c.action === "create" || existing.id !== current?.id)) {
            return yield* fail("List already exists.");
          }

          if (c.action === "create") {
            return page(
              yield* sql`INSERT INTO lists(name) VALUES(${name}) RETURNING *`.pipe(
                decodeRows(List),
              ),
            );
          }

          return page(
            yield* sql`UPDATE lists SET name=${name} WHERE name=${c.name} RETURNING *`.pipe(
              decodeRows(List),
            ),
          );
        }

        return page(
          yield* sql`UPDATE lists SET archived_at=${c.action === "archive" ? now : null} WHERE name=${c.name} RETURNING *`.pipe(
            decodeRows(List),
          ),
        );
      });

    const execute = (c: ListCommand, delivery: DeliveryDestination | null) =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;

        if (c.action === "briefing") {
          return yield* briefing(c, now);
        }

        const alerts = reminders(sql, localZone, defaultTime, now);

        if ("delivery" in c && (c.delivery !== null) !== (delivery !== null)) {
          return yield* fail(
            "Gateway reminders require a validated destination from the running worker.",
          );
        }

        if (c.action === "wait") {
          const updated =
            yield* sql`UPDATE list_items SET status='waiting',waiting_for=${c.waitingFor},
              version=version+1,updated_at=${now} WHERE id=${c.itemId} AND status IN ('open','waiting')
              AND (${c.version} IS NULL OR version=${c.version})
              AND list_id IN (SELECT id FROM lists WHERE archived_at IS NULL) RETURNING id`;

          if (!updated.length) {
            return yield* fail("Choose a current open or waiting item.");
          }

          return page(yield* sql`${items} WHERE i.id=${c.itemId}`.pipe(decodeRows(Item)));
        }

        if (c.action === "reminders") {
          return page(yield* alerts.list(c.itemId, c.after));
        }

        if (c.action === "remind") {
          return page(yield* alerts.byIds([yield* alerts.create(c.itemId, c.at, delivery)]));
        }

        if ("reminderId" in c) {
          return page(yield* alerts.byIds([yield* alerts.manage(c)]));
        }

        if (c.action === "lists") {
          return page(
            yield* sql`SELECT * FROM lists WHERE id > ${c.after ?? 0} ORDER BY id LIMIT 26`.pipe(
              decodeRows(List),
            ),
          );
        }

        if (c.action === "query") {
          return yield* queryItems(c, now);
        }

        if ("name" in c) {
          return yield* changeList(c, now);
        }

        const destination = c.list ? yield* find(c.list) : null;

        if (c.list && destination?.archivedAt !== null) {
          return yield* fail("Choose an existing active list.");
        }

        const ids: Array<number> = [];

        if (c.action === "add" || c.action === "add_reminded" || c.action === "follow_up") {
          const waiting = c.action === "follow_up";

          if (waiting && c.at === null && delivery !== null) {
            return yield* fail("Specify a check-in time for delivery.");
          }

          for (const title of c.titles) {
            const rows = yield* sql<{ id: number }>`
              INSERT INTO list_items(list_id,title,notes,due,priority,created_at,updated_at,status,waiting_for)
              VALUES(${destination?.id ?? 1},${title},${c.notes},${c.due},${c.priority ?? "normal"},${now},${now},${waiting ? "waiting" : "open"},${waiting ? c.waitingFor : null}) RETURNING id`;

            for (const row of rows) {
              ids.push(row.id);
            }
          }

          const checkIn = c.action === "add" ? null : c.at;

          if (checkIn !== null) {
            const remindersCreated = yield* Effect.forEach(ids, (id) =>
              alerts.create(id, checkIn, delivery),
            );

            return page(yield* alerts.byIds(remindersCreated));
          }
        } else {
          if (c.action === "move" && !destination) {
            return yield* fail("Specify the destination list.");
          }

          if (c.action !== "move" && c.list) {
            return yield* fail("Use move to change lists.");
          }

          const edits = c.title || c.notes || c.priority || c.due || c.clearDue || c.clearNotes;

          if (c.action === "edit" && !edits) {
            return yield* fail("Specify at least one field to edit.");
          }

          if (c.action !== "edit" && edits) {
            return yield* fail("Use edit to change item fields.");
          }

          if ((c.clearDue && c.due) || (c.clearNotes && c.notes)) {
            return yield* fail("Cannot set and clear the same field.");
          }

          for (const target of c.targets) {
            if (ids.includes(target.id) || (c.targets.length > 1 && !target.version)) {
              return yield* fail("Bulk edits require distinct IDs and versions.");
            }

            const [old] =
              yield* sql`${items} WHERE i.id=${target.id} AND l.archived_at IS NULL`.pipe(
                decodeRows(Item),
              );

            if (!old || (target.version !== null && old.version !== target.version)) {
              return yield* fail("Item missing or changed. Query again.");
            }

            const status = Match.value(c.action).pipe(
              Match.when("complete", () => "done" as const),
              Match.when("cancel", () => "cancelled" as const),
              Match.when("reopen", () => "open" as const),
              Match.orElse(() => old.status),
            );

            yield* sql`UPDATE list_items SET
              title=${c.title ?? old.title},
              notes=${c.clearNotes ? null : (c.notes ?? old.notes)},
              due=${c.clearDue ? null : (c.due ?? old.due)},
              priority=${c.priority ?? old.priority},
              list_id=coalesce(${destination?.id ?? null},list_id),
              status=${status},waiting_for=${status === "waiting" ? old.waitingFor : null},
              completed_at=${status === "done" ? (old.completedAt ?? now) : null},
              updated_at=${now}, version=version+1
              WHERE id=${target.id}`;
            ids.push(target.id);
          }
        }

        return page(
          yield* sql`${items} WHERE ${sql.in("i.id", ids)} ORDER BY i.id`.pipe(decodeRows(Item)),
        );
      });

    return {
      snapshot: Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;

        return {
          localDate: DateTime.formatIsoDate(DateTime.makeZonedUnsafe(now, { timeZone: localZone })),
          timeZone: localZone,
          lists: yield* sql`SELECT * FROM lists ORDER BY id`.pipe(decodeRows(List)),
          items:
            yield* sql`${items} WHERE l.archived_at IS NULL AND i.status!='cancelled' ORDER BY i.id`.pipe(
              decodeRows(Item),
            ),
          reminders: yield* reminders(sql, localZone, defaultTime, now).active,
        };
      }).pipe(
        Effect.mapError(
          () => new StoreError({ reason: "storage", message: "Could not load lists." }),
        ),
      ),
      run: (command, delivery = null) =>
        Schema.decodeUnknownEffect(ListCommand)(command).pipe(
          Effect.mapError(
            () =>
              new StoreError({
                reason: "invalid-request",
                message: "Invalid list command. Check names, dates and IDs.",
              }),
          ),
          Effect.flatMap((c) => sql.withTransaction(execute(c, delivery))),
          Effect.mapError((error) =>
            error instanceof StoreError
              ? error
              : new StoreError({ reason: "storage", message: "Could not read or write lists." }),
          ),
        ),
    };
  }),
);
