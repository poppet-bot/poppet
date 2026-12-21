import { Lists, Result } from "@poppet/lists";
import type { ListCommand } from "@poppet/lists";
import { StoreError } from "@poppet/store";
import { Effect } from "effect";
import { Argument, Command, Flag } from "effect/cli";

import type { CLIContext } from "#src/commands/context";
import { booleanFlag, jsonFlag } from "#src/commands/flags";
import { printParsed, tableOr } from "#src/output";

const render = ({ rows, next }: typeof Result.Type) => {
  const lines = rows.map((row) => {
    if ("itemId" in row) {
      return [
        String(row.id),
        String(row.itemId),
        new Date(row.at).toISOString(),
        row.state,
        row.destination ?? "local only (no message)",
        row.title,
      ];
    }

    return "title" in row
      ? [
          String(row.id),
          row.list,
          row.status,
          row.priority,
          row.due ?? "-",
          row.title,
          row.waitingFor ?? "-",
          row.nextCheckIn === null ? "-" : new Date(row.nextCheckIn).toISOString(),
          row.notes ?? "",
        ]
      : [String(row.id), row.name, row.archivedAt === null ? "active" : "archived"];
  });

  const headings =
    rows[0] && "itemId" in rows[0]
      ? ["ID", "ITEM", "TIME (UTC)", "STATE", "DELIVERY", "TITLE"]
      : rows[0] && "title" in rows[0]
        ? ["ID", "LIST", "STATUS", "PRIORITY", "DUE", "TITLE", "WAITING FOR", "NEXT (UTC)", "NOTES"]
        : ["ID", "LIST", "STATUS"];

  return (
    tableOr("No matches.", headings, lines) +
    (next === null ? "" : `\nMore results with --after ${next}`)
  );
};

const optional = (name: string) =>
  Flag.String(name).pipe(
    Flag.atMost(1),
    Flag.map(([value]) => value ?? null),
  );

const after = Flag.Int("after").pipe(
  Flag.atMost(1),
  Flag.map(([value]) => value ?? null),
);

const json = { json: jsonFlag };

const priority = Flag.Literals("priority", ["normal", "high"] as const).pipe(
  Flag.atMost(1),
  Flag.map(([value]) => value ?? null),
);

const fields = { notes: optional("notes"), priority, due: optional("due") };

const target = (id: number) => ({
  targets: [{ id, version: null }],
  list: null,
  title: null,
  notes: null,
  due: null,
  priority: null,
  clearDue: false,
  clearNotes: false,
});

export const listCommands = ({ runtime, queryWorker }: CLIContext) => {
  const run = (command: ListCommand, asJson: boolean) =>
    queryWorker(
      { kind: "lists", command },
      Lists.use((lists) => lists.run(command)).pipe(Effect.provide(runtime.lists)),
    ).pipe(Effect.flatMap((result) => printParsed(asJson, result, Result, render)));

  const name = Argument.String("name");
  const id = Argument.Int("id");
  const list = optional("list");

  const lists = Command.make("lists", { ...json, after }, ({ json, after }) =>
    run({ action: "lists", after }, json),
  ).pipe(
    Command.withDescription("Show and manage personal lists"),
    Command.withSubcommands([
      Command.make("add", { name, ...json }, ({ name, json }) =>
        run({ action: "create", name }, json),
      ),
      Command.make(
        "rename",
        { name, newName: Argument.String("new-name"), ...json },
        ({ name, newName, json }) => run({ action: "rename", name, newName }, json),
      ),
      ...(["archive", "restore"] as const).map((action) =>
        Command.make(action, { name, ...json }, ({ name, json }) => run({ action, name }, json)),
      ),
    ]),
  );

  const delivery = optional("to");
  const at = Flag.String("at");
  const reminderId = Argument.Int("reminder-id");

  const reminders = Command.make(
    "reminders",
    {
      ...json,
      after,
      itemId: Flag.Int("item").pipe(
        Flag.atMost(1),
        Flag.map(([value]) => value ?? null),
      ),
    },
    ({ json, ...args }) => run({ action: "reminders", ...args }, json),
  ).pipe(
    Command.withDescription("Show reminders and their delivery state"),
    Command.withSubcommands([
      Command.make(
        "add",
        { ...json, itemId: Argument.Int("item-id"), at, delivery },
        ({ json, ...args }) => run({ action: "remind", ...args }, json),
      ),
      Command.make("reschedule", { ...json, reminderId, at }, ({ json, ...args }) =>
        run({ action: "reschedule", ...args }, json),
      ),
      Command.make(
        "snooze",
        { ...json, reminderId, delay: Flag.String("in") },
        ({ json, ...args }) => run({ action: "snooze", ...args }, json),
      ),
      Command.make("cancel", { ...json, reminderId }, ({ json, reminderId }) =>
        run({ action: "cancel_reminder", reminderId }, json),
      ),
    ]),
  );

  const waitingFor = optional("waiting-for");
  const waiting = booleanFlag("waiting", "Select waiting items");

  const todo = Command.make(
    "todo",
    {
      ...json,
      after,
      list,
      priority,
      search: optional("search"),
      from: optional("from"),
      to: optional("to"),
      completedOn: optional("completed-on"),
      status: Flag.Literals("status", [
        "open",
        "waiting",
        "done",
        "cancelled",
        "all",
      ] as const).pipe(
        Flag.atMost(1),
        Flag.map(([value]) => value ?? null),
      ),
      waiting,
      today: booleanFlag("today", "Due today"),
      overdue: booleanFlag("overdue", "Past due"),
    },
    ({ json, today, overdue, waiting, ...filters }) =>
      run(
        {
          action: "query",
          ...filters,
          status: waiting ? "waiting" : filters.status,
          when: today ? "today" : overdue ? "overdue" : null,
        },
        json,
      ),
  ).pipe(
    Command.withDescription("Show and manage personal to-dos"),
    Command.withSubcommands([
      Command.make(
        "add",
        {
          waiting,
          waitingFor,
          remindAt: optional("remind-at"),
          delivery,
          titles: Argument.String("title").pipe(Argument.variadic({ min: 1 })),
          list,
          ...fields,
          ...json,
        },
        ({ json, remindAt, delivery, waiting, waitingFor, ...args }) => {
          if (waiting || waitingFor !== null) {
            return run({ action: "follow_up", waitingFor, ...args, at: remindAt, delivery }, json);
          }

          if (remindAt !== null) {
            return run({ action: "add_reminded", ...args, at: remindAt, delivery }, json);
          }

          if (delivery !== null) {
            return Effect.fail(
              new StoreError({ reason: "invalid-request", message: "--to requires --remind-at." }),
            );
          }

          return run({ action: "add", ...args }, json);
        },
      ),
      Command.make(
        "edit",
        {
          id,
          title: optional("title"),
          ...fields,
          clearDue: booleanFlag("clear-due", "Remove due date"),
          clearNotes: booleanFlag("clear-notes", "Remove notes"),
          ...json,
        },
        ({ json, id, ...args }) => run({ action: "edit", ...target(id), ...args }, json),
      ),
      Command.make("wait", { id, waitingFor, ...json }, ({ id, waitingFor, json }) =>
        run({ action: "wait", itemId: id, version: null, waitingFor }, json),
      ),
      Command.make("move", { id, name, ...json }, ({ id, name, json }) =>
        run({ action: "move", ...target(id), list: name }, json),
      ),
      ...(["done", "reopen", "cancel"] as const).map((action) =>
        Command.make(action, { id, ...json }, ({ id, json }) =>
          run({ action: action === "done" ? "complete" : action, ...target(id) }, json),
        ),
      ),
    ]),
  );

  return [lists, todo, reminders] as const;
};
