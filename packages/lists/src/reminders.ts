import { randomUUID } from "node:crypto";

import { decodeRows, StoreError } from "@poppet/store";
import type { DeliveryDestination } from "@poppet/store";
import { DateTime, Effect, Option } from "effect";
import type { SqlClient } from "effect/sql";

import { Reminder } from "#src/schema";
import type { ListCommand } from "#src/schema";

const invalid = (message: string) =>
  Effect.fail(new StoreError({ reason: "invalid-request", message }));

const key = () => `reminder:${randomUUID()}`;

const instant = (value: string, zone: string, defaultTime: string) => {
  const text = value.length === 10 ? `${value}T${defaultTime}` : value;

  const match =
    /^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})?$/u.exec(
      text,
    );

  if (
    !match ||
    !match[1] ||
    !Number.isFinite(Date.parse(match[1])) ||
    new Date(match[1]).toISOString().slice(0, 10) !== match[1]
  ) {
    return Number.NaN;
  }

  if (match[2]) {
    return Date.parse(text);
  }

  const result = DateTime.makeZoned(text + "Z", {
    timeZone: zone,
    adjustForTimeZone: true,
    disambiguation: "reject",
  });

  return Option.isSome(result) ? DateTime.toEpochMillis(result.value) : Number.NaN;
};

const delayMs = (value: string) => {
  const match = /^([1-9]\d*)([smhd])$/u.exec(value);

  if (!match) {
    return Number.NaN;
  }

  const scale = new Map([
    ["s", 1000],
    ["m", 60_000],
    ["h", 3_600_000],
    ["d", 86_400_000],
  ]);

  return Number(match[1]) * (scale.get(match[2] ?? "") ?? Number.NaN);
};

export const reminders = (
  sql: SqlClient.SqlClient,
  zone: string,
  defaultTime: string,
  now: number,
) => {
  const read = sql`SELECT r.id, r.item_id, i.title, r.at,
    CASE WHEN r.state = 'pending' AND r.destination IS NULL AND r.at <= ${now}
      THEN 'due' ELSE r.state END AS state,
    json_extract(r.destination, '$.adapter') || ':' ||
      json_extract(r.destination, '$.conversationId') AS destination
    FROM list_reminders r JOIN list_items i ON r.item_id = i.id`;

  const future = (at: number) =>
    Number.isSafeInteger(at) && at > now && at <= 8_640_000_000_000_000
      ? Effect.succeed(at)
      : invalid(
          "Choose a valid future time. Use YYYY-MM-DD, a local timestamp or an explicit UTC offset for ambiguous times.",
        );

  const create = (itemId: number, value: string, destination: DeliveryDestination | null) =>
    Effect.gen(function* () {
      const at = yield* future(instant(value, zone, defaultTime));

      const [row] = yield* sql<{ id: number }>`
        INSERT INTO list_reminders(item_id, at, destination, delivery_key)
        SELECT i.id, ${at}, ${destination === null ? null : JSON.stringify(destination)}, ${key()}
        FROM list_items i JOIN lists l ON l.id = i.list_id
        WHERE i.id = ${itemId} AND i.status IN ('open','waiting') AND l.archived_at IS NULL
        RETURNING id`;

      if (!row) {
        return yield* invalid("Choose an open or waiting item on an active list.");
      }

      return row.id;
    });

  const manage = (command: Extract<ListCommand, { reminderId: number }>) =>
    Effect.gen(function* () {
      const id = command.reminderId;

      let update = sql`state = 'cancelled'`;

      if (command.action !== "cancel_reminder") {
        const requested =
          command.action === "snooze"
            ? now + delayMs(command.delay)
            : instant(command.at, zone, defaultTime);

        const at = yield* future(requested);

        update = sql`state = 'pending', delivery_key = ${key()}, at = ${at}`;
      }

      const rows = yield* sql`UPDATE list_reminders SET ${update} WHERE id = ${id}
        AND (state IN ('pending','queued') OR (state = 'sent' AND ${command.action === "snooze" ? 1 : 0} = 1))
        AND item_id IN (
          SELECT i.id FROM list_items i JOIN lists l ON i.list_id = l.id
          WHERE i.status IN ('open','waiting') AND l.archived_at IS NULL
        ) RETURNING id`;

      if (rows.length === 0) {
        return yield* invalid("Reminder missing or no longer available for that change.");
      }

      return id;
    });

  return {
    create,
    manage,
    byIds: (ids: ReadonlyArray<number>) =>
      sql`${read} WHERE ${sql.in("r.id", ids)} ORDER BY r.id`.pipe(decodeRows(Reminder)),
    active: sql`${read} JOIN lists l ON l.id=i.list_id
      WHERE l.archived_at IS NULL AND i.status IN ('open','waiting') AND r.state!='cancelled'
      ORDER BY r.at,r.id`.pipe(decodeRows(Reminder)),
    list: (itemId: number | null, after: number | null) =>
      sql`${read} WHERE r.id>${after ?? 0} AND (${itemId} IS NULL OR r.item_id=${itemId}) ORDER BY r.id LIMIT 26`.pipe(
        decodeRows(Reminder),
      ),
  };
};

const weekdays = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];

const checkInDate = (text: string, now: number, zone: string) => {
  const day = text
    .replace(/^(?:no,? )?(?:give (?:them|it) until |check back |until |try again )?/u, "")
    .replace(/ instead$/u, "");

  if (/^\d{4}-\d{2}-\d{2}$/u.test(day)) {
    return day;
  }

  const today = DateTime.makeZonedUnsafe(now, { timeZone: zone });
  const weekday = weekdays.indexOf(day);

  if (weekday < 0 && day !== "tomorrow") {
    return null;
  }

  const days = day === "tomorrow" ? 1 : (weekday - DateTime.toParts(today).weekDay + 7) % 7 || 7;

  return DateTime.formatIsoDate(DateTime.add(today, { days }));
};

export const answerReminder = (
  sql: SqlClient.SqlClient,
  deliveryKey: string,
  reply: string,
  now: number,
  zone: string,
  defaultTime: string,
) =>
  Effect.gen(function* () {
    const [item] = yield* sql<{
      id: number;
      title: string;
    }>`SELECT i.id,i.title FROM list_reminders r
      JOIN list_items i ON i.id=r.item_id JOIN lists l ON l.id=i.list_id
      WHERE r.delivery_key=${deliveryKey} AND r.state='sent' AND i.version=r.item_version
      AND i.status IN ('open','waiting') AND l.archived_at IS NULL`;

    if (!item) {
      return "That reminder is no longer current. Check your list before making a change.";
    }

    const text = reply
      .trim()
      .toLowerCase()
      .replace(/[.!]+$/u, "");

    if (/^(?:done|resolved|completed|mark (?:it )?done)$/u.test(text)) {
      yield* sql`UPDATE list_items SET status='done', waiting_for=NULL, version=version+1,
        completed_at=${now},updated_at=${now} WHERE id=${item.id}`;

      return `Marked “${item.title}” as done.`;
    }

    const date = checkInDate(text, now, zone);
    const at = date === null ? Number.NaN : instant(date, zone, defaultTime);

    if (!Number.isFinite(at) || at <= now) {
      return "No changes made. Reply with Done, Tomorrow, a weekday or a future date (YYYY-MM-DD).";
    }

    yield* sql`UPDATE list_reminders SET state='pending',delivery_key=${key()},at=${at}
      WHERE delivery_key=${deliveryKey}`;

    return `I’ll check back about “${item.title}” on ${date} at ${defaultTime} (${zone}).`;
  });
