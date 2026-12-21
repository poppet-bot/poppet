import { describe, expect, test } from "bun:test";

import { viewsFor } from "#src/lists/views";
import type { Item } from "#src/lists/views";

describe("viewsFor", () => {
  test("when a check-in crosses local midnight, keeps the original list and separates it from overdue work", () => {
    const item: Item = {
      id: 1,
      title: "Check delivery",
      list: "Home",
      notes: null,
      priority: "normal",
      due: null,
      status: "waiting",
      waitingFor: "Jo",
      nextCheckIn: Date.parse("2026-06-01T23:30:00Z"),
      completedAt: null,
      version: 2,
    };

    const overdue: Item = {
      ...item,
      id: 2,
      status: "open",
      due: "2026-05-31",
      nextCheckIn: null,
      waitingFor: null,
    };

    const done: Item = { ...overdue, id: 3, status: "done", completedAt: 1 };

    const views = viewsFor({
      lists: [
        { id: 1, name: "Inbox", archivedAt: null },
        { id: 2, name: "Home", archivedAt: null },
      ],
      items: [item, overdue, done],
      reminders: [],
      timeZone: "Europe/London",
      localDate: "2026-06-01",
      revision: "1",
    });

    expect(
      Object.fromEntries(views.map((view) => [view.name, view.items.map((row) => row.id)])),
    ).toEqual({ Inbox: [], Home: [1, 2], Today: [2], Upcoming: [1], Waiting: [1], Completed: [3] });
  });
});
