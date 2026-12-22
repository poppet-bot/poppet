# Web chat

[Engineering notes](README.md)

Web chat is a browser client for the worker. The worker serves the built page and
an HTTP API for chat and [lists](lists.md) when `<data directory>/web.json` exists. Runs use the shared
agent, so web replies follow the same slots, budgets, and tool rules as other
chat. The [user guide](https://poppet.bot/docs/web-chat/) covers setup and the
reverse proxy.

| Path                                   | Owns                                                                         |
| -------------------------------------- | ---------------------------------------------------------------------------- |
| `packages/api/src/server.ts`           | The listener, host and origin checks, and route handlers                     |
| `packages/api/src/web-auth.ts`         | Browser sign-in, API token checks, and attempt limits                        |
| `packages/api/src/event-stream.ts`     | Server-sent events for a conversation, as snapshots or changes               |
| `packages/api/src/web-request.ts`      | Bounded request bodies and documented failure responses                      |
| `packages/api/src/web-assets.ts`       | Built web assets, their compressed copies, and cache headers                 |
| `packages/api/src/chat.ts`             | Submission receipts, runs, approval decisions, stop, and delete              |
| `packages/api/src/chat-views.ts`       | Conversation snapshots, message pages, summaries, and approval cards         |
| `packages/api/src/chat-stream.ts`      | Typed changes for event streams, and resuming them by event ID               |
| `packages/api/src/uploads.ts`          | Uploaded files, their expiry, and their use by a submission                  |
| `packages/api/src/contract.ts`         | The HttpApi definition, error types, and OpenAPI metadata                    |
| `packages/api/src/protocol.ts`         | Request and response schemas shared with clients                             |
| `packages/api/src/client.ts`           | A typed fetch client with no runtime dependencies                            |
| `packages/api/openapi.json`            | The generated OpenAPI document, checked in for review                        |
| `apps/cli/src/commands/worker/host.ts` | Where the worker finds the built web assets                                  |
| `apps/web/src/routes.ts`               | Typed `effect/ui` routes for `/`, `/lists` and `/chat/:id`                   |
| `apps/web/src/services/`               | `ChatApi` (`HttpApiClient` + SSE) and browser storage/confirm services       |
| `apps/web/src/auth/`                   | `Login` component (`SignIn` command) and shared wordmark                     |
| `apps/web/src/approvals/`              | `ApprovalInbox` modal and `ApprovalCard` components                          |
| `apps/web/src/markdown/`               | Lazy-loaded `MarkdownParser` + `Markdown.view` renderer                      |
| `apps/web/src/chat/`                   | `Workspace` and its commands, sidebar, transcript + `StickyScroll`, composer |
| `apps/web/src/app.ts`                  | Root `Connecting \| SignedOut \| SignedIn` state machine and `app.test.ts`   |
| `apps/web/src/styles/`                 | The Tailwind theme and Markdown styles                                       |
| `apps/web/src/main.ts`                 | The browser entry point                                                      |

The typed client reads `lists()` and writes `updateLists({ revision, change })`.
The worker checks the snapshot revision and runs the list command in one
transaction. A stale revision returns HTTP 409 with `lists_changed`. Reload
before retrying. A revision covers all visible lists, so an unrelated change
can also require a reload.

Each feature owns its `Html.component` and co-located `Command.Service`s.

## Build

`bun run build:web` runs the Tailwind CLI into `apps/web/.generated`, which Git
ignores, then bundles `index.html` with Bun and writes Brotli and gzip copies of
each asset. `bun run check` includes this build. The worker loads assets into
memory at start, so frontend changes need a rebuild and a worker restart. It
serves the compressed copy the browser accepts. Hashed scripts and styles are
cached for a year. `index.html` and the API are never cached. The Markdown
renderer is a separate script that loads after the page starts.

`bun run build:binary` embeds the web build and its compressed copies in
`dist/poppet`. The compiled worker serves those embedded files. Rebuild the
executable and restart the worker to pick up frontend changes.

## Settings

`web.json` must be a `0600` file owned by the Poppet user:

| Field           | Rule                                                                  |
| --------------- | --------------------------------------------------------------------- |
| `origin`        | The exact public origin. HTTP is accepted only for a loopback origin. |
| `hostname`      | A loopback address: `127.0.0.1`, `::1`, or `localhost`.               |
| `port`          | The listener port.                                                    |
| `accessKeyHash` | The lowercase hex SHA-256 of the access key.                          |
| `trustProxy`    | Optional. Use the last valid `X-Forwarded-For` from a loopback proxy. |

Remote access needs an HTTPS reverse proxy that keeps the public `Host` header and
does not buffer server-sent events. HTTPS also gives the page the secure context
it needs to create submission IDs. If the listener cannot start, the worker logs
why and keeps running everything else.

## Listener

- The server checks `Host` on every request. Requests without a bearer token
  must also have a `Sec-Fetch-Site` other than `cross-site`, and every non-GET
  request must send an `Origin` equal to `origin`.
- The access key is 32 to 256 characters. The server compares its hash in
  constant time.
- Logins live in memory: by default at most 32, each for 12 hours, as HttpOnly,
  `SameSite=Strict` cookies that are `Secure` over HTTPS. A login beyond `limits.webSessions` replaces
  the oldest. Sign-out, a worker restart, or a changed hash ends them.
- Sign-in attempts and failed API tokens share the configured per-minute limits,
  defaulting to 10 per client address and 60 in total.
- Ordinary connections and JSON bodies use `timeouts.webRequestSeconds`
  (10 seconds by default).
- At most 32 event streams stay open (`limits.webChatStreams`). The next one
  gets 429.
- A JSON body is at most 256 KiB (`limits.webChatBodyBytes`).

## API tokens

Native apps, scripts, and other integrations sign in with a named API token
instead of the access key. `poppet api token create <name>` prints a new token
once. `poppet api token list` shows each name with when it was created and last
used, and `poppet api token revoke <name>` removes it. Token commands go to the
worker when it owns the store. See [routing](cli.md#routing).

- A client sends `Authorization: Bearer <token>` with every request. A token has
  full access to the API.
- Only a SHA-256 hash of each token is saved, in the `api_tokens` table. Tokens
  carry 256 random bits, so a slow hash adds nothing.
- Bearer requests skip the `Origin` and `Sec-Fetch-Site` checks. Browsers add
  cookies on their own, which is what those checks guard against. They never add
  an `Authorization` header to a cross-site request without a CORS preflight, and
  the listener answers no preflight.
- A revoked token gets 401 on its next request. An open event stream checks its
  token on every poll and closes after revocation.
- The listener records last use at most once a minute.
- An approval decided with a token is attributed to `api (<name>)`. A decision
  made with the access key is attributed to `web (access-key holder)`.

## API

Every route is versioned under `/api/v1`. A breaking change gets a new version.
For a consumer-facing reference with request/response examples, see
[HTTP API](http-api.md).

| Route                                                      | Purpose                                                             |
| ---------------------------------------------------------- | ------------------------------------------------------------------- |
| `POST /api/v1/login`, `POST /api/v1/logout`                | Sign in and out                                                     |
| `GET /api/v1/lists`                                        | Lists, visible items, reminders, local date, time zone and revision |
| `POST /api/v1/lists`                                       | Apply a change against a revision and return the updated snapshot   |
| `GET /api/v1/sessions`                                     | Every session, most recent first                                    |
| `GET /api/v1/session-list?source=<origin>`                 | Sessions with one origin, plus the gateways that have sessions      |
| `GET /api/v1/skills`                                       | The skills a message can name as `$name`                            |
| `POST /api/v1/submissions`                                 | Submit a message with a client ID. Returns 202.                     |
| `POST /api/v1/uploads?name=<file name>`                    | Upload one file to attach. Returns 201.                             |
| `GET /api/v1/approvals`                                    | List pending approvals across all conversations                     |
| `POST /api/v1/approvals/<id>`                              | Decide an approval and return the stored outcome                    |
| `GET /api/v1/submissions/<id>`                             | Read a submission receipt, or 404                                   |
| `GET /api/v1/sessions/<id>`                                | A conversation snapshot                                             |
| `GET /api/v1/sessions/<id>/messages?before=<id>&limit=<n>` | One page of messages, newest first, with a `nextBefore` cursor      |
| `GET /api/v1/sessions/<id>/summary`                        | The latest reply, any pending approval, and the reply state         |
| `GET /api/v1/sessions/<id>/events`                         | Server-sent snapshots                                               |
| `GET /api/v1/openapi.json`                                 | The OpenAPI document. Needs no sign-in.                             |
| `POST /api/v1/sessions/<id>/stop`                          | Stop a web-started reply                                            |
| `DELETE /api/v1/sessions/<id>`                             | Delete a session. 404 if unknown, 409 while a reply runs.           |

The API never exposes credentials, continuation, or the worker socket. The
sidebar filters on `sessions.origin`, which store migration 6 added: `chat`,
`scheduled`, or `gateway:<id>`. `all` lists every origin. A
task that delivers to a gateway still counts as a scheduled session.

### Contract

`contract.ts` defines every route with Effect `HttpApi`, using the schemas in
`protocol.ts`. The listener serves the chat routes through `HttpApi`, which
decodes parameters and bodies, rejects unknown body properties, and encodes every
response through its schema. Sign-in, sign-out, and the event stream stay in the
listener, because they need cookies, client addresses, and a long-lived stream.
They are still part of the contract, so the OpenAPI document covers them.

The listener checks the host, origin, session, and body size and deadline before
any route runs. It then forwards the body it read to `HttpApi`.

After changing the contract, run `bun run --cwd packages/api openapi` and commit
`openapi.json`. A test fails while the checked-in copy differs from the contract.

### Errors

Every error is JSON with a stable `code` and a readable `message`:

| Status | Code                                           |
| ------ | ---------------------------------------------- |
| 400    | `invalid_request`                              |
| 401    | `unauthorized`, `incorrect_access_key`         |
| 403    | `forbidden`                                    |
| 404    | `not_found`                                    |
| 408    | `request_timeout`                              |
| 409    | `busy`, `submission_conflict`, `model_not_set` |
| 413    | `request_too_large`                            |
| 415    | `unsupported_media_type`                       |
| 429    | `rate_limited`                                 |
| 500    | `internal`                                     |

Clients branch on `code`. Messages may change.

### Clients

- `@poppet/api/client` is a typed `fetch` client. It imports only types, so it
  adds no runtime dependencies to a browser bundle. Pass `token` to send an API
  token instead of the sign-in cookie. A failed request throws `ApiError` with the
  HTTP status, even when a proxy returns an empty or malformed error body.
- Effect programs — including web chat — can call `HttpApiClient.make(Api)` with
  `Api` from `@poppet/api/contract`, which decodes every response.
- Other languages can generate a client from `openapi.json`.

### Pages and summaries

A snapshot holds the whole conversation, which suits web chat but not a phone or
a Watch. On 10,000 messages a snapshot took 37 ms and 4.6 MB, a page of 50 took
0.7 ms and 23 KB, and a summary took 0.3 ms and 677 bytes.

- A page reads at most four times `limit` stored rows, newest first, through
  `store.messagesBefore`. `limit` defaults to 50 and is at most 200. Tool results
  and tool-only steps count toward those rows but are not shown, so a page after a
  long tool sequence can be short. Its `nextBefore` still continues without gaps.
- Pages follow the snapshot's rules: they hide a running reply's saved steps,
  drop empty replies, and attach approval cards. New messages never shift older
  pages, because the cursor is a message ID.
- A summary holds the latest reply among the last 50 stored messages, cut to 500
  characters, plus the oldest pending approval from any channel. `reply` is
  `waiting` while that approval is pending, `running` while a reply is in
  progress, and `idle` otherwise.

## Submissions and runs

The browser makes a UUID for each message and keeps it in session storage until
the worker confirms receipt. `chat.ts` saves receipts in SQLite with their own
migration ledger. Reusing an ID returns the saved receipt, and reusing it with
different input fails, so recovery after a lost response never starts a second
run. Deleting a session removes its receipts.

Accepted replies run in worker-scoped fibers and keep going after a browser
disconnects or signs out. Stop interrupts only a reply started from the web. A
worker restart preserves runs parked for approval and interrupts other unfinished
replies. A completed answer stays saved even when updating its receipt was interrupted.

When bash or a reviewed MCP action needs approval, the reply pauses. Its card
shows the request in the transcript and locks the composer. Choose **Approve
once** or **Deny**. The authenticated decision is attributed to the web access-key
holder. The card keeps its outcome across reloads. The worker resumes decided
runs after disconnects or restarts and fails requests that expire.

Web runs have no task destination context. The first message supplies the title. `$name` mentions work, because `Agent.send`
resolves them.

## Needs you

Open **Needs you** in the sidebar to see pending Bash and MCP approvals across web,
gateway, and scheduled runs. Each entry shows the source conversation, requested
action, and expiry time. Expand it to inspect the full card and choose **Approve
once** or **Deny**. Anyone signed in with the web access key can make that decision.

The open inbox refreshes every five seconds and after a decision. The first
decision wins. The original channel resumes the run and delivers its reply there.

## Attachments

API clients attach files in two steps. `POST /api/v1/uploads?name=<file name>` takes
the raw file as the body and returns an upload ID. A submission then lists up to
`limits.attachmentsPerMessage` upload IDs in `attachments`. Web chat has no
attachment picker yet.

- An upload is checked like any attachment: PNG, JPEG, WebP, and GIF images up to
  `limits.imageBytes`, and UTF-8 text files with a known extension up to
  `limits.textFileBytes`. Too large gets 413 `request_too_large`, and any other
  file gets 415 `unsupported_attachment`. The body deadline is `timeouts.webUploadSeconds` (60 seconds by default).
- Uploads are saved in `api_uploads` with their owner: the web access-key holder
  or one API token. Another owner's upload reads as 404 `not_found`.
- An unused upload expires after an hour and then gets 410 `upload_expired`. The
  worker removes expired uploads every minute, on each upload, and when it starts.
- A submission claims its uploads in the transaction that saves its receipt.
  Another submission naming them gets 409 `upload_used`.
- The run passes the files to `Agent.send`, which saves them as attachments like
  a gateway message. When the run ends, the uploaded bodies are cleared. Each
  file's SHA-256 stays, so a retry that names the same uploads, or uploads the
  same files again, matches the saved receipt.
- Snapshots, pages, and change events list each user message's attachment names,
  types, and sizes, but not their content.

## Event stream

`/events` checks the session's change marker twice a second. A reconnect never
resubmits input, and two devices can watch the same reply. The stream has two
modes.

### Snapshots mode

This is the default, and web chat uses it. When the marker changes, the server
sends the whole current snapshot as an unnamed event, so a reconnect needs no
replay. The page reopens the stream after a proxy error.

### Changes mode

`?mode=changes` sends a `snapshot` event first. It holds the newest page of
messages, the receipts, and the running reply. After that it sends typed changes,
named after their `type`:

| Event      | Change                                                                          |
| ---------- | ------------------------------------------------------------------------------- |
| `message`  | A message became visible                                                        |
| `approval` | A card changed or was added on a message already sent. Replace by ID or add it. |
| `receipt`  | A submission receipt is new or changed                                          |
| `active`   | The running reply's text so far, or `null` when it ends                         |
| `session`  | The session, such as its title, changed                                         |

Each poll's changes form one batch, and the batch's last event carries an SSE `id`.
On reconnect, the browser's `EventSource` sends that ID as `Last-Event-ID`, and the
server sends only the changes after it. Every change can be applied twice, so a
client that loses part of a batch applies the repeated batch without harm.

- The server keeps what each ID's client has seen in memory: the newest message ID
  sent, and hashes of cards, receipts, the running reply, and the session. It
  keeps the 1,024 most recently used IDs.
- An unknown, evicted, or pre-restart ID gets a fresh `snapshot`, as do more than
  200 new stored messages at once.
- On a 500-message conversation, a snapshots-mode frame was 227 KB on every
  change. In changes mode, the first frame was 23 KB, and an `active` change for a
  2,000-character reply was about 2 KB.

## Frontend state

Web chat is built with `effect/ui` and `effect/ui/html`. The root `App`
component models authentication as a `Connecting | SignedOut | SignedIn` tagged
union, mounting `Login` when signed out and `Workspace` only while signed in.
Unmounting `Workspace` on sign-out automatically interrupts its in-flight
commands, polling timer, and SSE stream; sign-out also clears the pending
submission in session storage. Inside `Workspace`, `RefreshSessions` runs with
`mode: "switch"` so switching sidebar filters cancels older requests, SSE
snapshots stream through an Effect `Subscription` decoded with `effect/encoding`
`Sse`, `BrowserRouter` owns `/`, `/lists` and `/chat/:id`, and the session list polls
every five seconds while visible. Nothing retries a submission by itself.
Browser back and forward clear the error and the sidebar.

Forget recovery checks for a saved receipt first. A receipt opens its
conversation. A missing receipt clears the tab's pending submission, which does
not prove the message was lost. If the check fails, the tab keeps the recovery
ID.

## Rendering

Replies render through a lazy-loaded `Component.lazy` chunk using
`effect/ui/html`'s `MarkdownParser.parseMarkdownLenient` and `Markdown.view`,
producing DOM nodes directly without `innerHTML`. Raw HTML is escaped as literal
text, except a few attribute-free inline tags (`<br>`, `<sub>`, `<kbd>`, etc.)
rendered as structured elements. Inline images become plain alt text and
task-list checkboxes are dropped. Links keep only `http`, `https`, `mailto`, and
relative targets, and open in a new tab. Markdown styles are scoped in the
stylesheet, because generated elements carry no utility classes.

## Not supported

An attachment picker, a message queue, search, renaming, model and skill selection,
reasoning display, copy buttons, and run details.
