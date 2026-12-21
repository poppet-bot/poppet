import { ListBoard, ListUpdate } from "@poppet/api/protocol";
import { Effect, Schema } from "effect";
import { Command, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import { wordmark } from "#src/auth/wordmark";
import { viewsFor } from "#src/lists/views";
import type { Item } from "#src/lists/views";
import { ChatApi, WebApiError } from "#src/services/chat-api";

export class LoadLists extends Command.Service<LoadLists>()("lists/Load", {
  args: { update: Schema.NullOr(ListUpdate) },
  success: ListBoard,
  error: WebApiError,
  mode: "switch",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ChatApi;

      return ({ update }) => api.lists(update);
    }),
  );
}

const empty = {
  capture: "",
  name: "",
  rename: "",
  title: "",
  notes: "",
  priority: "",
  due: "",
  list: "",
  waiting: "",
  at: "",
  delivery: "",
};

const Message = UiSchema.TaggedEnum({
  Field: {
    field: Schema.Literals([
      "capture",
      "name",
      "rename",
      "title",
      "notes",
      "priority",
      "due",
      "list",
      "waiting",
      "at",
      "delivery",
    ]),
    value: Schema.String,
  },
  Select: { view: Schema.String },
  Edit: { id: Schema.Int },
  Manage: {},
  Reload: {},
  Save: { change: ListUpdate.fields.change },
  Loaded: { board: ListBoard, captured: Schema.Boolean },
  Failed: { error: Schema.String },
});

const load = (update: ListUpdate | null) =>
  LoadLists.make({ update }).pipe(
    Command.match({
      onSuccess: (board) => Message.Loaded({ board, captured: update?.change.action === "add" }),
      onFailure: (error) =>
        Message.Failed({
          error:
            error.status === 401 ? "Session expired. Refresh the page to sign in." : error.message,
        }),
    }),
  );

const target = (item: Item) => ({
  targets: [{ id: item.id, version: item.version }],
  title: null,
  notes: null,
  due: null,
  priority: null,
  list: null,
  clearNotes: false,
  clearDue: false,
});

const control =
  "min-w-0 rounded-md border border-line bg-navy px-3 py-2 text-cream mobile:min-h-11 mobile:text-base";

const primary = "border-transparent bg-accent font-semibold text-navy hover:bg-accent-hover";

type Change = ListUpdate["change"];

export const Lists = Html.component({
  name: "Lists",
  model: Schema.Struct({
    board: Schema.NullOr(ListBoard),
    view: Schema.String,
    editing: Schema.Int,
    managing: Schema.Boolean,
    error: Schema.String,
    busy: Schema.Boolean,
    fields: Schema.Record(Schema.String, Schema.String),
  }),
  message: Message,
}).make({
  init: ($) =>
    $.set({
      board: null,
      view: "1",
      editing: 0,
      managing: false,
      error: "",
      busy: true,
      fields: empty,
    }).run(load(null)),
  update: {
    Field: ($, { field, value }) => $.evolve({ fields: { ...$.model.fields, [field]: value } }),
    Select: ($, { view }) => $.evolve({ view, editing: 0, managing: false }),
    Manage: ($) =>
      $.evolve({
        managing: !$.model.managing,
        fields: {
          ...$.model.fields,
          rename: $.model.board?.lists.find((l) => String(l.id) === $.model.view)?.name ?? "",
        },
      }),
    Edit: ($, { id }) => {
      const i = $.model.board?.items.find((item) => item.id === id);

      if (!i || id === $.model.editing) {
        return $.evolve({ editing: 0 });
      }

      return $.evolve({
        editing: id,
        fields: {
          ...$.model.fields,
          title: i.title,
          notes: i.notes ?? "",
          due: i.due ?? "",
          priority: i.priority,
          list: i.list,
          waiting: i.waitingFor ?? "",
          at: "",
          delivery: "",
        },
      });
    },
    Reload: ($) => $.evolve({ busy: true, error: "" }).run(load(null)),
    Save: ($, { change }) =>
      $.model.board && !$.model.busy
        ? $.evolve({ busy: true, error: "" }).run(
            load({ revision: $.model.board.revision, change }),
          )
        : $.model,
    Failed: ($, { error }) => $.evolve({ busy: false, error }),
    Loaded: ($, { board, captured }) =>
      $.evolve({
        board,
        busy: false,
        error: "",
        editing: 0,
        managing: false,
        fields: { ...empty, capture: captured ? "" : ($.model.fields.capture ?? "") },
      }),
  },
  view: (h, model) => {
    const { board, busy, error } = model;

    const reload = h.button
      .class("shrink-0")
      .disabled(busy)
      .on("click", Message.Reload())
      .children("Reload lists");

    const back = h.a.attr("href", "/").class("py-2").children("← Chat");

    const alert = error
      ? h.p
          .attr("role", "alert")
          .class("sticky top-2 z-10 rounded-md bg-surface-raised p-3 text-error")
          .children(error)
      : undefined;

    if (!board) {
      return h.main
        .class("mx-auto flex max-w-xl flex-col items-start gap-5 p-6")
        .children(back, busy ? "Loading lists…" : alert, reload);
    }

    const views = viewsFor(board);
    const current = views.find((v) => v.id === model.view) ?? views[0];

    if (!current) {
      return h.p("Inbox is missing.");
    }

    const lists = board.lists.filter((l) => l.archivedAt === null);
    const named = lists.find((l) => String(l.id) === current.id);
    const destination = named?.name ?? "Inbox";
    const f = { ...empty, ...model.fields };

    const time = new Intl.DateTimeFormat(undefined, {
      dateStyle: "medium",
      timeStyle: "short",
      timeZone: board.timeZone,
    });

    const input = (field: keyof typeof empty, label: string, max: number, type = "text") =>
      h.input
        .class(control + " w-full")
        .disabled(busy)
        .attr("type", type)
        .attr("aria-label", label)
        .attr("placeholder", label)
        .attr("maxlength", String(max))
        .value(f[field])
        .on("input", ({ value }) => Message.Field({ field, value }));

    const select = (field: "priority" | "list", label: string, values: ReadonlyArray<string>) =>
      h.label.class("grid min-w-0 gap-1").children(
        label,
        h.select
          .disabled(busy)
          .class(control)
          .value(f[field])
          .on("change", ({ value }) => Message.Field({ field, value }))
          .children(values.map((v) => h.option.key(v).attr("value", v).children(v))),
      );

    const save = (label: string, change: Change | null, style = "") =>
      h.button
        .class(style)
        .attr("type", "button")
        .disabled(!change || busy)
        .on("click", change ? Message.Save({ change }) : Message.Reload())
        .children(label);

    const editor = (i: Item) =>
      h.div.class("my-3 grid gap-3 rounded-lg bg-surface p-4").children(
        h.label.children("Title", input("title", "Title", 240)),
        h.label.children(
          "Notes",
          h.textarea
            .disabled(busy)
            .class(control + " w-full")
            .attr("maxlength", "1000")
            .value(f.notes)
            .on("input", ({ value }) => Message.Field({ field: "notes", value })),
        ),
        h.div
          .class("grid grid-cols-2 gap-3 mobile:grid-cols-1")
          .children(
            h.label.children("Due date", input("due", "Due date", 10, "date")),
            select("priority", "Priority", ["normal", "high"]),
          ),
        save(
          "Save changes",
          f.title.trim()
            ? {
                ...target(i),
                action: "edit",
                title: f.title.trim(),
                notes: f.notes.trim() || null,
                clearNotes: !f.notes.trim(),
                priority: f.priority === "high" ? "high" : "normal",
                due: f.due || null,
                clearDue: !f.due,
              }
            : null,
          primary,
        ),
        h.div.class("grid grid-cols-[1fr_auto] items-end gap-2").children(
          select(
            "list",
            "List",
            lists.map((l) => l.name),
          ),
          save("Move", f.list !== i.list ? { ...target(i), action: "move", list: f.list } : null),
        ),
        i.status === "done"
          ? undefined
          : h.div.class("grid gap-3").children(
              h.div.class("flex flex-wrap gap-2").children(
                input("waiting", "Waiting for", 160),
                save(i.status === "waiting" ? "Update waiting" : "Mark waiting", {
                  action: "wait",
                  itemId: i.id,
                  version: i.version,
                  waitingFor: f.waiting.trim() || null,
                }),
                i.status === "waiting"
                  ? save("Resume", { ...target(i), action: "reopen" })
                  : undefined,
              ),
              h.h3
                .class("border-t border-line pt-3 font-semibold")
                .children("Reminders · " + board.timeZone),
              input("at", "Reminder time", 32, "datetime-local"),
              input("delivery", "Delivery (blank for local only)", 256),
              save(
                "Add reminder",
                f.at
                  ? {
                      action: "remind",
                      at: f.at,
                      itemId: i.id,
                      delivery: f.delivery.trim() || null,
                    }
                  : null,
              ),
              board.reminders
                .filter((r) => r.itemId === i.id)
                .map((r) =>
                  h.div
                    .key(String(r.id))
                    .class("flex flex-wrap gap-2")
                    .children(
                      h.p
                        .class("w-full wrap-anywhere")
                        .children(
                          time.format(r.at) +
                            " · " +
                            (r.destination ?? "Local only") +
                            " · " +
                            r.state,
                        ),
                      ["pending", "queued", "due", "sent"].includes(r.state)
                        ? save("Snooze 1 hour", { action: "snooze", reminderId: r.id, delay: "1h" })
                        : undefined,
                      ["pending", "queued", "due"].includes(r.state)
                        ? [
                            save(
                              "Reschedule",
                              f.at ? { action: "reschedule", reminderId: r.id, at: f.at } : null,
                            ),
                            save("Cancel reminder", {
                              action: "cancel_reminder",
                              reminderId: r.id,
                            }),
                          ]
                        : undefined,
                    ),
                ),
            ),
      );

    const row = (i: Item) => {
      const done = i.status === "done";
      const next = board.reminders.find((r) => r.itemId === i.id && r.at === i.nextCheckIn);

      const info = [
        i.list,
        i.priority === "high" ? "High priority" : null,
        i.due ? "Due " + i.due : null,
        i.status === "waiting" ? "Waiting for " + (i.waitingFor ?? "a reply") : null,
        next
          ? "Check-in " + time.format(next.at) + " · " + (next.destination ?? "Local only")
          : null,
      ]
        .filter(Boolean)
        .join(" · ");

      return h.li
        .key(String(i.id))
        .class("border-b border-line")
        .children(
          h.div.class("flex items-start gap-2 py-3").children(
            save(
              done ? "✓" : "",
              { ...target(i), action: done ? "reopen" : "complete" },
              "mt-1 size-6 shrink-0 rounded-full border-control-border p-0 text-accent mobile:min-h-6",
            ).attr("aria-label", (done ? "Reopen " : "Complete ") + i.title),
            h.button
              .class("min-w-0 flex-1 border-0 bg-transparent px-2 py-0.5 text-left wrap-anywhere")
              .attr("aria-expanded", model.editing === i.id ? "true" : "false")
              .on("click", Message.Edit({ id: i.id }))
              .children(
                h.span.class("block text-base font-medium").children(i.title),
                h.span.class("block text-[0.8rem] text-muted").children(info),
              ),
          ),
          model.editing === i.id ? editor(i) : undefined,
        );
    };

    const capture = f.capture.trim();

    return h.main.class("flex min-h-dvh mobile:flex-col").children(
      h.aside
        .class(
          "flex w-[232px] shrink-0 flex-col gap-2 border-r border-line bg-surface-recessed px-3 py-4 mobile:w-full mobile:border-r-0 mobile:border-b",
        )
        .children(
          h.div.class("mb-3 flex items-center justify-between").children(wordmark(h), back),
          h.nav.class("grid min-w-0 grid-cols-1 gap-1 mobile:hidden").children(
            views.map((v) =>
              h.button
                .key(v.id)
                .class(
                  "flex items-center justify-between gap-3 border-transparent bg-transparent text-left aria-[current=page]:bg-surface-hover",
                )
                .attr("aria-current", current.id === v.id ? "page" : undefined)
                .on("click", Message.Select({ view: v.id }))
                .children(
                  h.span.class("truncate").children(v.name),
                  h.span.class("text-xs text-muted tabular-nums").children(String(v.items.length)),
                ),
            ),
          ),
          h.select
            .class(control + " hidden mobile:block")
            .attr("aria-label", "View")
            .value(current.id)
            .on("change", ({ value }) => Message.Select({ view: value }))
            .children(
              views.map((v) =>
                h.option
                  .key(v.id)
                  .attr("value", v.id)
                  .children(v.name + " (" + v.items.length + ")"),
              ),
            ),
          h.button
            .on("click", Message.Manage())
            .children(model.managing ? "Close" : "Manage lists"),
          model.managing
            ? h.div.class("grid gap-2").children(
                input("name", "New list name", 80),
                save(
                  "Create list",
                  f.name.trim() ? { action: "create", name: f.name.trim() } : null,
                ),
                named && named.id !== 1
                  ? [
                      input("rename", "List name", 80),
                      save(
                        "Rename",
                        f.rename.trim()
                          ? { action: "rename", name: named.name, newName: f.rename.trim() }
                          : null,
                      ),
                      save("Archive", { action: "archive", name: named.name }),
                    ]
                  : undefined,
                board.lists
                  .filter((l) => l.archivedAt !== null)
                  .map((l) =>
                    save("Restore " + l.name, { action: "restore", name: l.name }, "wrap-anywhere"),
                  ),
              )
            : undefined,
        ),
      h.section
        .class("mx-auto flex w-full min-w-0 max-w-3xl flex-1 flex-col gap-5 px-8 py-10 mobile:p-4")
        .children(
          h.header
            .class("flex items-center justify-between gap-3")
            .children(
              h.h1.class("min-w-0 text-2xl font-semibold wrap-anywhere").children(current.name),
              reload,
            ),
          alert,
          h.form
            .class("flex gap-2")
            .on(
              "submit",
              capture
                ? Message.Save({
                    change: {
                      action: "add",
                      titles: [capture],
                      list: destination,
                      priority: null,
                      notes: null,
                      due: null,
                    },
                  })
                : Message.Field({ field: "capture", value: "" }),
            )
            .children(
              input("capture", "Add to " + destination, 240),
              h.button
                .class(primary)
                .attr("type", "submit")
                .disabled(busy || !capture)
                .children("Add"),
            ),
          busy ? h.p.attr("role", "status").children("Updating lists…") : undefined,
          current.items.length
            ? h.ul.children(current.items.map(row))
            : h.p
                .class("py-10 text-center text-muted wrap-anywhere")
                .children("No items in " + current.name + "."),
        ),
    );
  },
});
