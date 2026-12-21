import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { StoreLive } from "@poppet/store";
import { ConfigProvider, Effect, Layer } from "effect";
import { TestClock } from "effect/testing";

import { Lists, ListsLive } from "#src/service";

import { testAppConfig } from "../../../tools/testing/app-config";

const fixture = async <A, E>(program: Effect.Effect<A, E, Lists>) => {
  const directory = await mkdtemp(join(tmpdir(), "poppet-lists-"));
  const store = StoreLive.pipe(Layer.provide(testAppConfig(directory)));

  try {
    return await Effect.runPromise(
      program.pipe(
        Effect.provide(ListsLive.pipe(Layer.provide(store))),
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromUnknown({ timeZone: "America/New_York" }),
        ),
        Effect.provide(TestClock.layer()),
      ),
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
};

const fields = { list: null, notes: null, due: null, priority: null };

const query = {
  action: "query",
  list: null,
  priority: null,
  after: null,
  when: null,
  search: null,
  status: null,
  from: null,
  to: null,
  completedOn: null,
} as const;

const complete = {
  ...fields,
  action: "complete",
  clearDue: false,
  clearNotes: false,
  title: null,
} as const;

describe("ListsLive", () => {
  const create = {
    ...fields,
    action: "add_reminded",
    titles: ["MOT"],
    at: "2027-04-01",
    delivery: null,
  } as const;

  const reminders = { action: "reminders", itemId: null, after: null } as const;

  test("when deadlines and check-ins overlap at a local day boundary, reports each active item once", () =>
    fixture(
      Effect.gen(function* () {
        const { run } = yield* Lists;
        yield* TestClock.setTime(Date.parse("2026-03-09T03:30Z"));
        yield* run({
          ...create,
          action: "follow_up",
          titles: ["Refund"],
          waitingFor: "Shop",
          due: "2026-03-07",
          at: "2026-03-09T03:45Z",
        });
        yield* run({
          ...fields,
          action: "add",
          titles: ["Due", "Finished", "Dropped"],
          due: "2026-03-08",
        });
        yield* run({ ...complete, targets: [{ id: 3, version: 1 }] });
        yield* run({ ...complete, action: "cancel", targets: [{ id: 4, version: 1 }] });
        yield* run({
          ...create,
          action: "follow_up",
          titles: ["Later"],
          waitingFor: "Sam",
          at: "2026-03-09T04:00Z",
        });
        yield* run({ ...fields, action: "add", titles: ["Last day"], due: "2026-03-14" });
        yield* run({ ...fields, action: "add", titles: ["Outside"], due: "2026-03-15" });
        yield* run({ ...create, titles: ["Call"], at: "2026-03-09T03:50Z" });
        const daily = yield* run({ action: "briefing", mode: "daily", after: null });
        expect(daily).toMatchObject({
          localDate: "2026-03-08",
          timeZone: "America/New_York",
          rows: [
            { title: "Refund", section: "overdue", waitingFor: "Shop" },
            { title: "Due", section: "today" },
            { title: "Call", section: "upcoming" },
          ],
        });
        const weekly = yield* run({ action: "briefing", mode: "weekly", after: null });
        expect(weekly.rows).toMatchObject([
          { id: 1 },
          { id: 2 },
          { id: 5, section: "waiting" },
          { id: 6, section: "upcoming" },
          { id: 8 },
        ]);
      }),
    ));

  test("when an item reaches 14 local days without edits, only the weekly review surfaces it as neglected", () =>
    fixture(
      Effect.gen(function* () {
        const { run } = yield* Lists;
        yield* TestClock.setTime(Date.parse("2026-02-23T14:00Z"));
        yield* run({ ...fields, action: "add", titles: ["Old", "Edited"] });
        yield* TestClock.setTime(Date.parse("2026-03-09T12:59Z"));
        const weekly = { action: "briefing", mode: "weekly", after: null } as const;
        expect((yield* run(weekly)).rows).toEqual([]);
        yield* run({ ...complete, action: "edit", title: "New", targets: [{ id: 2, version: 1 }] });
        yield* TestClock.adjust("1 minute");
        expect((yield* run(weekly)).rows).toMatchObject([{ title: "Old", section: "neglected" }]);
        expect((yield* run({ ...weekly, mode: "daily" })).rows).toEqual([]);
      }),
    ));

  test("when a local reminder has no time, defaults to the owner’s morning and stays visible once due", () =>
    fixture(
      Effect.gen(function* () {
        const { run } = yield* Lists;
        const at = Date.parse("2027-04-01T13:00:00Z");
        expect((yield* run(create)).rows).toMatchObject([
          { itemId: 1, at, destination: null, state: "pending" },
        ]);
        yield* run({ action: "remind", itemId: 1, at: "2027-04-01T10:00", delivery: null });
        yield* TestClock.setTime(at);
        expect((yield* run(reminders)).rows).toMatchObject([
          { state: "due" },
          { state: "pending" },
        ]);
        yield* run({ action: "cancel_reminder", reminderId: 1 });
        yield* run({ action: "reschedule", reminderId: 2, at: "2027-04-01T14:00+01:00" }).pipe(
          Effect.flip,
        );
        yield* run({ action: "reschedule", reminderId: 2, at: "2027-04-01T15:00+01:00" });
        expect((yield* run(reminders)).rows).toMatchObject([
          { state: "cancelled" },
          { at: at + 3_600_000 },
        ]);
      }),
    ));

  test("when a local time is skipped or repeated, rejects the whole item batch until an offset is specified", () =>
    fixture(
      Effect.gen(function* () {
        const { run } = yield* Lists;

        for (const at of ["2027-03-14T02:30", "2027-11-07T01:30"]) {
          expect(yield* Effect.isFailure(run({ ...create, at, titles: ["One", "Two"] }))).toBe(
            true,
          );
        }

        expect((yield* run(query)).rows).toEqual([]);
        expect((yield* run(reminders)).rows).toEqual([]);
        expect((yield* run({ ...create, at: "2027-11-07T01:30-05:00" })).rows).toMatchObject([
          { at: Date.parse("2027-11-07T06:30Z") },
        ]);
      }),
    ));

  test("when matches span pages, continues after the last matching ID", () =>
    fixture(
      Effect.gen(function* () {
        const { run } = yield* Lists;
        const titles = Array.from({ length: 25 }, (_, index) => "Book " + String(index));
        yield* run({ ...fields, action: "add", titles: ["Skip"] });
        yield* run({ ...fields, action: "add", titles });
        yield* run({ ...fields, action: "add", titles: ["Last"], notes: "book" });
        const first = yield* run({ ...query, search: "book" });
        expect(first.rows).toHaveLength(25);
        expect(first.next).toBe(26);
        const last = yield* run({ ...query, search: "book", after: first.next });
        expect(last.rows).toMatchObject([{ title: "Last" }]);
        expect(last.next).toBeNull();
      }),
    ));

  test("when the second item changed after selection, rolls back the entire batch", () =>
    fixture(
      Effect.gen(function* () {
        const { run } = yield* Lists;
        yield* run({ ...fields, action: "add", titles: ["Milk", "Bread"] });
        yield* run({ ...complete, action: "edit", title: "Rye", targets: [{ id: 2, version: 1 }] });
        expect(
          yield* Effect.isFailure(
            run({
              ...complete,
              targets: [
                { id: 1, version: 1 },
                { id: 2, version: 1 },
              ],
            }),
          ),
        ).toBe(true);
        expect((yield* run(query)).rows).toMatchObject([
          { title: "Milk", version: 1 },
          { title: "Rye", version: 2 },
        ]);
      }),
    ));
  test("when UTC is already tomorrow, uses the owner's local day for deadlines and completion", () =>
    fixture(
      Effect.gen(function* () {
        const { run } = yield* Lists;
        yield* TestClock.setTime(Date.parse("2026-03-09T03:30:00Z"));
        yield* run({ ...fields, action: "add", titles: ["Today"], due: "2026-03-08" });
        yield* run({ ...fields, action: "add", titles: ["Earlier"], due: "2026-03-07" });
        expect((yield* run({ ...query, when: "today" })).rows).toMatchObject([{ title: "Today" }]);
        expect((yield* run({ ...query, when: "overdue" })).rows).toMatchObject([
          { title: "Earlier" },
        ]);
        yield* run({ ...complete, targets: [{ id: 1, version: 1 }] });
        expect((yield* run({ ...query, completedOn: "2026-03-08" })).rows).toMatchObject([
          { title: "Today" },
        ]);
        expect((yield* run({ ...query, completedOn: "2026-03-09" })).rows).toEqual([]);
      }),
    ));
});
