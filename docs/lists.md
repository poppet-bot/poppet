# Personal lists and to-dos

[Engineering notes](README.md)

Chat, the web app and the CLI share personal lists in the local store. Other
agents can read them through [`poppet mcp serve`](mcp.md#serving-poppet). The CLI
never needs a model. The CLI uses the worker when it owns the store.

## Web app

Open **Lists** in the chat sidebar or go to `/lists`. Quick entry goes to
Inbox unless you are viewing a named list. Use **Manage lists** to create a
list, rename or archive the selected list, or restore an archived list.

Today includes overdue items, items due today and reminders through today.
Upcoming shows future due dates and next check-ins. Waiting shows outstanding
follow-ups, ordered by check-in. Completed shows finished items, newest first.
Select a title to edit the original item, change lists or mark it waiting.
Use the circle beside the title to finish an item or reopen it in Completed.

Enter a time in the displayed Poppet time zone. Leave delivery blank for
a local-only reminder or enter a configured gateway such as `telegram` or
`adapter:conversationId`. To move an existing reminder, enter a new time
and choose **Reschedule** beside that reminder. Snooze sets a new time one
hour from now. Reload lists to see changes made in chat or the CLI.

## CLI

Each argument to `todo add` is a separate item. Quote multi-word titles.
The examples assume an empty store.

```fish
poppet lists add Shopping
poppet todo add Milk Eggs "Brown bread" --list Shopping
poppet todo done 1
poppet todo add "Book MOT" --priority high --due 2027-01-31
poppet todo edit 4 --notes "Call the garage"
poppet todo --list Shopping --json
poppet todo --today
poppet todo --overdue
```

- `lists` shows active and archived lists. Use `lists rename OLD NEW`,
  `lists archive NAME` and `lists restore NAME`. Archiving hides the items
  from queries and edits until the list is restored. Inbox is always available.
- `todo` shows open items across active lists. Filter with `--list`,
  `--search` (title, notes and waiting-for detail), `--priority normal|high`,
  `--status open|waiting|done|cancelled|all`, inclusive `--from` and `--to` due dates,
  or `--completed-on` (defaults to done items).
- `todo add` defaults to Inbox. Use `todo move ID NAME` to change lists.
  `todo edit ID` accepts `--title`, `--notes`, `--priority`, `--due`,
  `--clear-notes` and `--clear-due`. Use `todo done ID`, `todo cancel ID` or
  `todo reopen ID` to change status.
- Dates use YYYY-MM-DD in the configured time zone or the system zone when
  unset. Due dates never schedule a prompt or send a notification.
- All commands support `--json`. Queries return up to 25 rows. When `next`
  is non-null, pass it as `--after` with the same filters for the next page.

## Follow-ups

Use `--waiting` for outstanding replies or `--waiting-for` to name a person,
organisation or expected outcome. A check-in is optional.

```fish
poppet todo add "Boiler repair" --waiting-for Landlord --remind-at 2027-04-02 --to telegram
poppet todo --waiting
poppet todo wait 4 --waiting-for Garage
poppet todo reopen 4
```

`todo --waiting` shows the next outstanding reminder in UTC. JSON exposes
`waitingFor` and `nextCheckIn` (epoch milliseconds). Reopening clears the
waiting detail and keeps outstanding reminders. Completing or cancelling
the item stops them.

In chat, ask “What am I waiting for?” or “Check back on Friday about the
boiler repair.” Poppet can offer to track an unresolved commitment and asks
before creating a follow-up from a passing mention. Set
`lists.suggestFollowUps` to `false` to disable those suggestions.
Poppet asks for updates without reading your email.

Reply directly to a delivered reminder with **Done**, **Tomorrow**, a weekday
such as **Tuesday**, or a future **YYYY-MM-DD** date. Deferring keeps the item
waiting and moves that reminder to the default local time. A weekday means
the next occurrence, including next week if today is that weekday.
An unclear reply leaves the item unchanged. See [gateway delivery](gateways.md#delivery)
for supported reply targets.

## Reminders

Each open or waiting item can have several reminders. Create one alongside an item with
`--remind-at` or use `reminders add` with an existing item ID. Creation is
atomic, so an invalid time or destination leaves no partial shopping list.

```fish
poppet todo add "Collect parcel" --remind-at 2027-04-01
poppet reminders add 5 --at 2027-04-02T14:30 --to telegram
poppet reminders --item 5
poppet reminders snooze 1 --in 30m
poppet reminders reschedule 2 --at 2027-04-03T08:00Z
poppet reminders cancel 1
```

The last three commands take a reminder ID. Snooze counts from now in seconds,
minutes, hours or 24-hour days (`s`, `m`, `h`, `d`). It also works after a
successful send while the item is open. Completing or cancelling the item, or
archiving its list, cancels pending and queued reminders. Reopening or restoring
does not reinstate them. A send already in progress can still arrive.

Date-only values use `lists.defaultReminderTime` (09:00 by default). Local
timestamps use `timeZone` or the system zone. For skipped or repeated local
times, supply an explicit offset. Times must be in the future. The CLI displays
UTC and JSON uses epoch milliseconds.

Without `--to`, reminders remain local. Check `poppet reminders` to see them
change from pending to due. No message is sent. For delivery, run the worker
and pass a gateway name for its home conversation or
`--to gateway:conversation-id`. In messaging chat, ask to be reminded here or
in the home conversation. The gateway validates the destination before saving
and checks access again before sending. A disabled gateway leaves reminders
waiting for that gateway. Delivery failures appear as failed or uncertain.
See [gateway delivery](gateways.md#delivery).

## Chat and storage

`@poppet/lists` owns the list, item and reminder tables. Each batch of up to 25 items
runs in one transaction. Chat queries current item IDs and versions before
changing items. A missing, archived or changed item rolls back the whole edit.
The agent asks for clarification when a description matches multiple items.

Interactive chat uses `poppet_lists.query_items` and `poppet_lists.manage_items`.
List entries are data. The agent withdraws writes after untrusted input under
the same rules as memory. Scheduled runs receive only the query tool.
List entries and reminder details are data and cannot authorise actions.

## Scheduled reviews

Use `poppet skills show daily-briefing` or `poppet skills show weekly-review`
to inspect the bundled procedures. Configure a model with tool support and set
`timeZone` in `config.json` to your [local zone](configuration.md#time-zone).
Adjust the example schedules to match. The task zone controls when the worker
runs. The list service uses the configured owner zone, falling back to the
system zone, to decide what is due.

```fish
poppet tasks add Morning --skill daily-briefing --cron '0 8 * * 1-5' --tz Europe/London "Brief me. Skip empty reports."
poppet tasks add Weekly --skill weekly-review --cron '0 17 * * 5' --tz Europe/London "Review my lists. Suggest follow-ups."
```

Keep the [worker](worker.md) running. These examples save results locally.
For messaging, add `--to telegram` or another configured gateway before the
quoted prompt. The worker validates the destination when adding the task.
Each task saves a [skill snapshot](skills.md#snapshots). The weekly prompt
opts in to suggestions. Leave out “Suggest follow-ups” for a summary alone.

Both routines use the paged `briefing` action of `query_items`. A daily
briefing includes overdue and due-today items, reminders through the end of
today and waiting items with no later check-in. The weekly review covers
today and the next six local dates, all waiting items, and open items left
unedited for at least 14 local days. Each active item appears in its first
matching section, in order of overdue, today, waiting, upcoming and neglected.
Completed, cancelled and archived items are excluded.

The skill asks the model to return exactly `NO_REPLY` after a successful
empty query when the prompt requests silence. The gateway suppresses that
answer. A failed query is an error, and the skill instructs the model to
report incomplete results. No list or reminder mutation tool is available.
