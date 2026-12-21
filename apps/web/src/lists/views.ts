import type { ListBoard } from "@poppet/api/protocol";

export type Item = ListBoard["items"][number];

export const viewsFor = (board: ListBoard) => {
  const active = board.items.filter((i) => i.status !== "done");
  const day = new Intl.DateTimeFormat("sv-SE", { timeZone: board.timeZone });

  const next = (item: Item) =>
    [item.due, item.nextCheckIn === null ? null : day.format(item.nextCheckIn)]
      .filter((value) => value !== null)
      .sort();

  const dated = active.map((item) => ({ item, dates: next(item) }));

  const schedule = (upcoming: boolean) =>
    dated
      .flatMap(({ item, dates }) => {
        const date = dates.find((d) => (upcoming ? d > board.localDate : d <= board.localDate));

        return date ? [{ item, date }] : [];
      })
      .sort((a, b) => a.date.localeCompare(b.date))
      .map((row) => row.item);

  const lists = board.lists
    .filter((l) => l.archivedAt === null)
    .map((l) => ({
      id: String(l.id),
      name: l.name,
      items: active.filter((i) => i.list === l.name),
    }));

  const filters = [
    { id: "today", name: "Today", items: schedule(false) },
    { id: "upcoming", name: "Upcoming", items: schedule(true) },
    {
      id: "waiting",
      name: "Waiting",
      items: active
        .filter((i) => i.status === "waiting")
        .sort((a, b) => (a.nextCheckIn ?? Infinity) - (b.nextCheckIn ?? Infinity)),
    },
    {
      id: "completed",
      name: "Completed",
      items: board.items
        .filter((i) => i.status === "done")
        .sort((a, b) => (b.completedAt ?? 0) - (a.completedAt ?? 0)),
    },
  ];

  return [...lists.slice(0, 1), ...filters, ...lists.slice(1)];
};
