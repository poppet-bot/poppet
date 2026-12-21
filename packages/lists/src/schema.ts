import { Schema } from "effect";

const text = (max: number) =>
  Schema.NonEmptyString.check(Schema.isTrimmed(), Schema.isMaxLength(max));

const name = text(80);
const title = text(240);
const notes = text(1000);
const id = Schema.Int.check(Schema.isGreaterThan(0));

const date = Schema.String.check(
  Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/u),
  Schema.makeFilter((value) => {
    const parsed = new Date(value);

    return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
  }),
);

const priority = Schema.Literals(["normal", "high"]);
const status = Schema.Literals(["open", "waiting", "done", "cancelled"]);
const page = { after: Schema.NullOr(id) };

const batch = <S extends Schema.Top>(s: S) =>
  Schema.Array(s).check(Schema.isMinLength(1), Schema.isMaxLength(25));

const fields = {
  list: Schema.NullOr(name),
  notes: Schema.NullOr(notes),
  due: Schema.NullOr(date),
  priority: Schema.NullOr(priority),
};

const schedule = { at: text(48), delivery: Schema.NullOr(text(256)) };

export const Query = Schema.Union([
  Schema.Struct({
    action: Schema.Literal("briefing"),
    mode: Schema.Literals(["daily", "weekly"]),
    ...page,
  }),
  Schema.Struct({ action: Schema.Literal("reminders"), itemId: Schema.NullOr(id), ...page }),
  Schema.Struct({ action: Schema.Literal("lists"), ...page }),
  Schema.Struct({
    action: Schema.Literal("query"),
    ...page,
    list: fields.list,
    priority: fields.priority,
    status: Schema.NullOr(Schema.Literals(["open", "waiting", "done", "cancelled", "all"])),
    search: Schema.NullOr(title),
    when: Schema.NullOr(Schema.Literals(["today", "overdue"])),
    from: fields.due,
    to: fields.due,
    completedOn: fields.due,
  }),
]);

const waitingFor = Schema.NullOr(text(160));

export const Change = Schema.Union([
  Schema.Struct({
    action: Schema.Literal("follow_up"),
    titles: batch(title),
    ...fields,
    ...schedule,
    at: Schema.NullOr(schedule.at),
    waitingFor,
  }),
  Schema.Struct({
    action: Schema.Literal("wait"),
    itemId: id,
    version: Schema.NullOr(id),
    waitingFor,
  }),
  Schema.Struct({
    action: Schema.Literal("add_reminded"),
    titles: batch(title),
    ...fields,
    ...schedule,
  }),
  Schema.Struct({ action: Schema.Literal("remind"), itemId: id, ...schedule }),
  Schema.Struct({ action: Schema.Literal("reschedule"), reminderId: id, at: text(48) }),
  Schema.Struct({ action: Schema.Literal("snooze"), reminderId: id, delay: text(16) }),
  Schema.Struct({ action: Schema.Literal("cancel_reminder"), reminderId: id }),
  Schema.Struct({ action: Schema.Literals(["create", "archive", "restore"]), name }),
  Schema.Struct({ action: Schema.Literal("rename"), name, newName: name }),
  Schema.Struct({ action: Schema.Literal("add"), titles: batch(title), ...fields }),
  Schema.Struct({
    action: Schema.Literals(["edit", "move", "complete", "reopen", "cancel"]),
    targets: batch(Schema.Struct({ id, version: Schema.NullOr(id) })),
    ...fields,
    title: Schema.NullOr(title),
    clearDue: Schema.Boolean,
    clearNotes: Schema.Boolean,
  }),
]);

export const ListCommand = Schema.Union([...Query.members, ...Change.members]);

export type ListCommand = typeof ListCommand.Type;

export const List = Schema.Struct({ id, name, archivedAt: Schema.NullOr(Schema.Int) });

export const Item = Schema.Struct({
  id,
  list: name,
  title,
  notes: fields.notes,
  due: fields.due,
  priority,
  status,
  version: id,
  completedAt: Schema.NullOr(Schema.Int),
  section: Schema.optionalKey(
    Schema.Literals(["overdue", "today", "upcoming", "waiting", "neglected"]),
  ),
  waitingFor,
  nextCheckIn: Schema.NullOr(Schema.Int),
});

export const Reminder = Schema.Struct({
  id,
  itemId: id,
  title,
  at: Schema.Int,
  state: Schema.Literals([
    "pending",
    "due",
    "queued",
    "sending",
    "sent",
    "cancelled",
    "failed",
    "uncertain",
  ]),
  destination: Schema.NullOr(Schema.String),
});

export const Result = Schema.Struct({
  rows: Schema.Array(Schema.Union([List, Item, Reminder])),
  next: Schema.NullOr(id),
  localDate: Schema.optionalKey(date),
  timeZone: Schema.optionalKey(Schema.String),
});

export const ListSnapshot = Schema.Struct({
  lists: Schema.Array(List),
  items: Schema.Array(Item),
  reminders: Schema.Array(Reminder),
  localDate: date,
  timeZone: Schema.String,
});
