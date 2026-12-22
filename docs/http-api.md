# HTTP API

[Engineering notes](README.md)

Poppet's worker exposes a versioned HTTP API under `/api/v1` for building native
apps, scripts, Watch or mobile clients, and custom integrations. Clients can list
conversations, send messages with file attachments, stream replies over
Server-Sent Events (SSE), and decide pending tool approvals.

The API is served by the same listener as [web chat](web-chat.md) whenever
`<data directory>/web.json` is configured. For internal implementation details,
see [web-chat.md](web-chat.md).

## Base URL and OpenAPI

All API routes are prefixed with `/api/v1` on the worker's configured `origin`
(for example `https://poppet.example` or `http://127.0.0.1:8080`). Breaking
changes will be introduced under a new version prefix.

An OpenAPI 3.1 specification is served without authentication at:

```text
GET /api/v1/openapi.json
```

A checked-in copy also lives at [`packages/api/openapi.json`](../packages/api/openapi.json).

## Authentication

### API tokens (recommended)

Native apps, scripts, and integrations authenticate with a named API token:

```sh
poppet api token create my-app
```

Poppet prints the token once (prefixed with `poppet_`). Send it as a bearer
token on every request:

```http
Authorization: Bearer poppet_...
```

- Token names must be 1–64 lowercase letters, digits, or hyphens, starting with
  a letter or digit (`^[a-z0-9][a-z0-9-]{0,63}$`).
- A token grants full access to the API.
- List tokens with `poppet api token list` and revoke one with
  `poppet api token revoke <name>`.
- Revoked tokens receive `401 unauthorized` on their next request, and any open
  event stream closes on its next poll.
- Approvals decided with a token are attributed to `api (<name>)`.
- Bearer requests skip `Origin` and `Sec-Fetch-Site` checks. The listener does
  not answer CORS preflight requests.

### Session cookies (browser clients)

Same-origin browser clients can sign in with the web access key instead of an
API token:

- `POST /api/v1/login` sets an `HttpOnly; SameSite=Strict; Path=/` session
  cookie (`__Host-poppet` over HTTPS, `poppet` over HTTP).
- `POST /api/v1/logout` ends the session and clears the cookie.
- Cookie-authenticated requests must not send `Sec-Fetch-Site: cross-site`, and
  every non-`GET` request must send an `Origin` header matching the configured
  `origin` (`403 forbidden` otherwise).
- Sessions are kept in worker memory (default: up to 32 sessions, 12-hour TTL;
  oldest evicted when full; cleared on worker restart).
- Approvals decided with a cookie are attributed to `web (access-key holder)`.

### Host check and rate limits

Every request must send a `Host` header matching the configured `origin`
(`403 forbidden` otherwise). Failed sign-in attempts and invalid bearer tokens
share per-minute rate limits (default: 10 per client IP, 60 total), returning
`429 rate_limited` when exceeded.

## Request and response conventions

- **Content type**: JSON endpoints require `Content-Type: application/json`
  (`415 unsupported_media_type` otherwise).
- **Strict JSON bodies**: Unknown properties in JSON request bodies are rejected
  with `400 invalid_request`.
- **Caching**: API responses always include `Cache-Control: no-store`.
- **Identifiers**:
  - Session IDs match `^[A-Za-z0-9_-]{1,128}$`.
  - Submission IDs, upload IDs, and approval IDs are 36-character lowercase
    UUIDs (`^[a-f0-9-]{36}$`).
- **Timestamps**: All timestamps (`updatedAt`, `expiresAt`) are integer Unix
  milliseconds.

## Endpoints

### Sign in and sign out

#### `POST /api/v1/login`

Signs in a browser client using the access key configured in `web.json`.

Request body:

```json
{
  "key": "<32 to 256 character access key>"
}
```

Response (`200 OK`, plus `Set-Cookie`):

```json
{ "ok": true }
```

Errors: `400 invalid_request`, `401 incorrect_access_key`, `429 rate_limited`.

#### `POST /api/v1/logout`

Ends the current cookie session and clears the cookie. Requires authentication.

Response (`200 OK`):

```json
{ "ok": true }
```

### Sessions

#### `GET /api/v1/sessions`

Returns every conversation across all origins, ordered by `updatedAt`
descending.

Response (`200 OK`):

```json
[
  {
    "id": "0195c8a2-...",
    "title": "Check server uptime",
    "provider": "openai",
    "model": "gpt-5",
    "updatedAt": 1765492362000
  }
]
```

#### `GET /api/v1/session-list`

Returns conversations filtered by origin, plus the gateway IDs that have
sessions.

Query parameters:

| Parameter | Required | Default | Values                                                               |
| --------- | -------- | ------- | -------------------------------------------------------------------- |
| `source`  | No       | `chat`  | `chat`, `scheduled`, `gateway:<id>` (e.g. `gateway:slack`), or `all` |

Response (`200 OK`):

```json
{
  "sessions": [
    {
      "id": "0195c8a2-...",
      "title": "Check server uptime",
      "provider": "openai",
      "model": "gpt-5",
      "updatedAt": 1765492362000
    }
  ],
  "gateways": ["discord", "slack"]
}
```

#### `GET /api/v1/sessions/:id`

Returns a full snapshot of a conversation: metadata, all visible messages
(oldest first), submission receipts, and the currently streaming reply if one is
in progress.

Response (`200 OK`):

```json
{
  "session": {
    "id": "0195c8a2-...",
    "title": "Check server uptime",
    "provider": "openai",
    "model": "gpt-5",
    "updatedAt": 1765492362000
  },
  "messages": [
    {
      "id": 41,
      "runId": "3f9c4b1e-0a1b-4c2d-8e3f-1234567890ab",
      "role": "user",
      "text": "Summarize this log.",
      "attachments": [{ "name": "build.log", "mediaType": "text/plain", "size": 1024 }]
    },
    {
      "id": 42,
      "runId": "3f9c4b1e-0a1b-4c2d-8e3f-1234567890ab",
      "role": "assistant",
      "text": "The build passed with 2 warnings."
    }
  ],
  "receipts": [
    {
      "id": "3f9c4b1e-0a1b-4c2d-8e3f-1234567890ab",
      "sessionId": "0195c8a2-...",
      "status": "completed",
      "error": null
    }
  ],
  "active": null
}
```

Notes:

- While a reply is running, `active` is `{ "id", "input", "text" }` and the
  running reply's intermediate saved steps are omitted from `messages`.
- `attachments` on user messages contains metadata only, never file content.
- `approvals` is included on assistant messages that triggered approval cards.
- For large conversations or bandwidth-constrained clients, prefer
  `GET /api/v1/sessions/:id/messages` and `GET /api/v1/sessions/:id/summary`.

Errors: `404 not_found`.

#### `GET /api/v1/sessions/:id/messages`

Returns one page of visible messages, **newest first**, with a cursor for
reading older messages.

Query parameters:

| Parameter | Required | Default | Range / rule                                                |
| --------- | -------- | ------- | ----------------------------------------------------------- |
| `before`  | No       | —       | Positive integer message ID; returns messages older than it |
| `limit`   | No       | `50`    | Integer from `1` to `200`                                   |

Response (`200 OK`):

```json
{
  "messages": [
    {
      "id": 42,
      "runId": "3f9c4b1e-0a1b-4c2d-8e3f-1234567890ab",
      "role": "assistant",
      "text": "The build passed with 2 warnings."
    }
  ],
  "nextBefore": 41
}
```

Pass `nextBefore` back as `before` to fetch the next older page. When no older
messages remain, `nextBefore` is `null`.

Each call scans at most `4 * limit` stored rows. Hidden steps (such as tool
results and tool-only turns) count toward that window, so a page after a long
tool sequence can contain fewer than `limit` messages (or even be empty) while
still returning a non-null `nextBefore`. Keep paging until `nextBefore` is
`null`. Because cursors are message IDs, newly arriving messages never shift
older pages.

Errors: `404 not_found` (unknown session or `before` message ID).

#### `GET /api/v1/sessions/:id/summary`

Returns a compact overview of a conversation: the latest reply text (from the
last 50 stored rows, truncated to 500 characters), the oldest pending approval
from any channel, the reply state, and the latest submission receipt.

Response (`200 OK`):

```json
{
  "session": {
    "id": "0195c8a2-...",
    "title": "Check server uptime",
    "provider": "openai",
    "model": "gpt-5",
    "updatedAt": 1765492362000
  },
  "latestReply": {
    "id": 42,
    "text": "The build passed with 2 warnings.",
    "truncated": false
  },
  "pendingApproval": null,
  "reply": "idle",
  "latestReceipt": {
    "id": "3f9c4b1e-0a1b-4c2d-8e3f-1234567890ab",
    "sessionId": "0195c8a2-...",
    "status": "completed",
    "error": null
  }
}
```

`reply` is `"waiting"` when `pendingApproval` is non-null, `"running"` when a
reply is in progress, and `"idle"` otherwise.

Errors: `404 not_found`.

#### `POST /api/v1/sessions/:id/stop`

Interrupts an in-progress reply that was started through the HTTP API or web
chat. If no API/web reply is currently running for the session, the request
still succeeds as a no-op.

Response (`200 OK`):

```json
{ "ok": true }
```

#### `DELETE /api/v1/sessions/:id`

Deletes a conversation and its submission receipts.

Response (`200 OK`):

```json
{ "ok": true }
```

Errors: `404 not_found`, `409 busy` (a reply is currently running).

### Skills

#### `GET /api/v1/skills`

Returns the owner's skills and the bundled ones, ordered by name. A message
applies one by naming it as `$name` in `text`, so an app can suggest these while
the user types. Manual-only skills are included. Invalid skill files are not,
because a message that names one fails.

Response (`200 OK`):

```json
[
  {
    "name": "deploy",
    "description": "Deploy: Build the site and check it."
  }
]
```

`description` is the skill's first heading and paragraph, shortened to
`limits.skillDescriptionBytes` (default 240 bytes). It is empty if the skill has
neither.

### Submissions and receipts

#### `POST /api/v1/submissions`

Submits a user message to an existing conversation or starts a new one. Replies
run asynchronously in the worker and continue even if the client disconnects.

Request body:

```json
{
  "id": "3f9c4b1e-0a1b-4c2d-8e3f-1234567890ab",
  "sessionId": null,
  "text": "Summarize this log.",
  "attachments": ["9a8b7c6d-1234-4567-89ab-cdef01234567"]
}
```

| Field         | Type              | Rules                                                            |
| ------------- | ----------------- | ---------------------------------------------------------------- |
| `id`          | `string`          | Client-generated lowercase UUID (`^[a-f0-9-]{36}$`).             |
| `sessionId`   | `string \| null`  | Existing session ID, or `null` to create a new conversation.     |
| `text`        | `string`          | 1–32,768 characters; must contain non-whitespace.                |
| `attachments` | `string[]` (opt.) | Distinct upload IDs from `POST /api/v1/uploads` (default max 4). |

Response (`202 Accepted`):

```json
{
  "id": "3f9c4b1e-0a1b-4c2d-8e3f-1234567890ab",
  "sessionId": "0195c8a2-...",
  "status": "accepted",
  "error": null
}
```

**Idempotency and retry safety**:

- Generate a fresh UUID for each new message and persist it until you receive a
  response.
- If a network error occurs, retry `POST /api/v1/submissions` with the **same**
  `id`, `sessionId`, `text`, and attachments (either the same upload IDs or
  re-uploaded copies of the exact same files). Poppet returns the existing
  receipt instead of starting a second run.
- Reusing an `id` with different input returns `409 submission_conflict`.

Errors:

- `400 invalid_request`: malformed body, duplicate upload IDs, or too many
  attachments.
- `404 not_found`: unknown `sessionId` or unknown/unowned upload ID.
- `409 busy`: the conversation already has a reply running or waiting for
  approval.
- `409 submission_conflict`: `id` was already used for a different message.
- `409 model_not_set`: `sessionId` is `null` and no default model is configured
  in `config.json`.
- `409 upload_used`: an upload ID was already claimed by another submission.
- `410 upload_expired`: an upload expired before being claimed.
- `429 rate_limited`: 16 replies are already running concurrently.

#### `GET /api/v1/submissions/:id`

Reads the saved receipt for a submission ID. Useful for recovering after a lost
connection before deciding whether to retry.

Response (`200 OK`):

```json
{
  "id": "3f9c4b1e-0a1b-4c2d-8e3f-1234567890ab",
  "sessionId": "0195c8a2-...",
  "status": "completed",
  "error": null
}
```

`status` is one of `"accepted"`, `"completed"`, `"failed"`, or `"interrupted"`.
When `"failed"` or `"interrupted"`, `error` contains a human-readable reason.

Errors: `404 not_found`.

### File uploads (attachments)

Attaching files to a message is a two-step flow: upload each file to get an
upload ID, then include those IDs in `POST /api/v1/submissions`.

#### `POST /api/v1/uploads`

Uploads one raw file body.

Query parameters:

| Parameter | Required | Rules                                                                   |
| --------- | -------- | ----------------------------------------------------------------------- |
| `name`    | Yes      | 1–255 characters. File extension is used to recognise plain-text files. |

Request body: raw file bytes (for example `Content-Type: application/octet-stream`).

Response (`201 Created`):

```json
{
  "id": "9a8b7c6d-1234-4567-89ab-cdef01234567",
  "name": "build.log",
  "mediaType": "text/plain",
  "size": 1024,
  "expiresAt": 1765495962000
}
```

Supported file types and limits:

- **Images**: PNG, JPEG, WebP, and GIF (detected by file signature, not
  extension), up to `limits.imageBytes` (default 5 MiB).
- **Plain text**: valid UTF-8 without NUL bytes and a recognised text or source
  extension (`.txt`, `.md`, `.markdown`, `.log`, `.csv`, `.tsv`, `.json`,
  `.jsonl`, `.yaml`, `.yml`, `.toml`, `.xml`, `.html`, `.css`, `.js`, `.mjs`,
  `.cjs`, `.ts`, `.tsx`, `.jsx`, `.py`, `.rb`, `.go`, `.rs`, `.swift`, `.java`,
  `.kt`, `.c`, `.h`, `.cc`, `.cpp`, `.hpp`, `.cs`, `.sh`, `.fish`, `.zsh`,
  `.sql`, `.diff`, `.patch`), up to `limits.textFileBytes` (default 64 KiB).

Ownership and expiry:

- Uploads belong to the caller that created them (the specific API token or the
  web access-key holder). Another caller referencing the ID gets `404 not_found`.
- Unused uploads expire after **1 hour** (`410 upload_expired`).
- Each upload can be attached to at most one submission (`409 upload_used`).

Errors: `400 invalid_request`, `408 request_timeout`, `413 request_too_large`,
`415 unsupported_attachment`.

### Approvals

When a run needs owner approval for a Bash command or reviewed MCP action, the
run pauses until an authenticated caller approves or denies it.

#### `GET /api/v1/approvals`

Lists all pending approvals across web, gateway, and scheduled conversations.

Response (`200 OK`):

```json
[
  {
    "card": {
      "id": "7d6e5f4a-1111-4222-8333-444455556666",
      "title": "Run shell command",
      "summary": "Check disk usage",
      "fields": [{ "label": "Directory", "value": "/Users/alice", "code": true, "inline": true }],
      "codeBlock": {
        "label": "Command",
        "language": "sh",
        "content": "df -h",
        "truncated": false
      },
      "state": "pending",
      "actor": null
    },
    "conversation": "Web · Check server uptime",
    "action": "df -h",
    "expiresAt": 1765495962000
  }
]
```

`card` is a `ChatApproval` object:

| Field       | Type                   | Notes                                                                                 |
| ----------- | ---------------------- | ------------------------------------------------------------------------------------- |
| `id`        | `string`               | Approval UUID.                                                                        |
| `title`     | `string`               | Short heading for the prompt.                                                         |
| `summary`   | `string`               | Brief description of the requested action.                                            |
| `fields`    | `Array<object>`        | `{ label, value, code?, inline? }` key-value metadata.                                |
| `codeBlock` | `object` (opt.)        | `{ label, language, content, truncated }` when a command or snippet is shown.         |
| `args`      | `Array<object>` (opt.) | `{ key, value, truncated }` structured arguments (e.g. MCP tool parameters).          |
| `details`   | `string` (opt.)        | Full canonical payload when `codeBlock` or `args` were truncated.                     |
| `state`     | `string`               | `"pending"`, `"approved"`, `"denied"`, `"expired"`, `"cancelled"`, or `"superseded"`. |
| `actor`     | `string \| null`       | Who decided it (e.g. `"api (my-app)"` or `"web (access-key holder)"`).                |

#### `POST /api/v1/approvals/:id`

Records an approval decision. The first decision wins; if the approval was
already decided or expired, the stored state is returned unchanged.

Request body:

```json
{
  "decision": "approved"
}
```

`decision` must be `"approved"` or `"denied"`.

Response (`200 OK`):

```json
{
  "state": "approved"
}
```

Errors: `400 invalid_request`, `404 not_found`.

### Event stream (Server-Sent Events)

#### `GET /api/v1/sessions/:id/events`

Streams live updates for a conversation over Server-Sent Events
(`Content-Type: text/event-stream`, `X-Accel-Buffering: no`). The server checks
for changes every 500 ms and sends `: connected\n\n` keepalive comments while
idle. At most `limits.webChatStreams` (default 32) streams can stay open at
once; additional streams get `429 rate_limited`.

Query parameters and headers:

| Name            | Location | Required | Values / notes                                            |
| --------------- | -------- | -------- | --------------------------------------------------------- |
| `mode`          | Query    | No       | `"snapshots"` (default) or `"changes"`                    |
| `Last-Event-ID` | Header   | No       | Changes mode only: resume from the last received batch ID |

Errors: `400 invalid_request`, `404 not_found`, `429 rate_limited`.

#### Snapshots mode (`?mode=snapshots`, default)

Sends unnamed SSE events (`data: <ChatSnapshot JSON>\n\n`) whenever the
conversation changes. Each frame is the complete `ChatSnapshot`, so reconnecting
requires no replay logic.

#### Changes mode (`?mode=changes`, recommended for native/mobile clients)

Sends a compact initial snapshot followed by typed, idempotent delta events.
Every event is named after its `type` field (`event: <type>`):

| SSE `event` | Payload shape                                                 | How to apply                                                       |
| ----------- | ------------------------------------------------------------- | ------------------------------------------------------------------ |
| `snapshot`  | `{ type: "snapshot", session, page, receipts, active }`       | Replace local state (`page` is a `MessagePage`, newest first).     |
| `message`   | `{ type: "message", message: ChatMessage }`                   | Upsert message by `message.id`.                                    |
| `approval`  | `{ type: "approval", messageId: number, card: ChatApproval }` | Replace card with matching `card.id` on `messageId`, or append it. |
| `receipt`   | `{ type: "receipt", receipt: Receipt }`                       | Upsert receipt by `receipt.id`.                                    |
| `active`    | `{ type: "active", active: { id, input, text } \| null }`     | Replace streaming reply state (`null` when the reply ends).        |
| `session`   | `{ type: "session", session: ChatSession }`                   | Replace session metadata (such as an updated `title`).             |

Example frames:

```text
event: snapshot
id: 3a9f1c2b4d5e-1
data: {"type":"snapshot","session":{...},"page":{"messages":[...],"nextBefore":null},"receipts":[...],"active":null}

event: active
id: 3a9f1c2b4d5e-2
data: {"type":"active","active":{"id":"3f9c4b1e-...","input":"Hi","text":"Hello!"}}

event: message
data: {"type":"message","message":{"id":43,"runId":"3f9c4b1e-...","role":"assistant","text":"Hello!"}}

event: active
id: 3a9f1c2b4d5e-3
data: {"type":"active","active":null}
```

Resumption rules:

- Each poll's changes form a batch; the **last** event in the batch carries an
  SSE `id:`.
- On reconnect, send that ID in the `Last-Event-ID` header (browsers'
  `EventSource` does this automatically).
- All change events are idempotent, so replaying a partially received batch is
  safe.
- The server retains the 1,024 most recently used event IDs in memory. If an ID
  is unknown, evicted, from before a worker restart, or more than 200 stored
  messages arrived since, the server sends a fresh `snapshot` event instead.

## Errors

Every error response is a JSON object with a stable `code` and a human-readable
`message`:

```json
{
  "code": "busy",
  "message": "Wait for the current reply or stop it before sending."
}
```

Always branch on `code`, not `message`, as message wording may change.

| Status | Code                     | Meaning                                                                  |
| ------ | ------------------------ | ------------------------------------------------------------------------ |
| `400`  | `invalid_request`        | Malformed JSON, unknown body field, or invalid parameter/query value.    |
| `401`  | `unauthorized`           | Missing session cookie or unknown/revoked API token.                     |
| `401`  | `incorrect_access_key`   | Wrong access key passed to `POST /api/v1/login`.                         |
| `403`  | `forbidden`              | `Host`, `Origin`, or `Sec-Fetch-Site` check failed.                      |
| `404`  | `not_found`              | Unknown route, session, message cursor, submission, upload, or approval. |
| `408`  | `request_timeout`        | Request body or upload did not finish within the configured timeout.     |
| `409`  | `busy`                   | Conversation already has a running/waiting reply (on submit or delete).  |
| `409`  | `submission_conflict`    | Submission `id` was already used with different input.                   |
| `409`  | `model_not_set`          | Tried to start a new session with no model set in `config.json`.         |
| `409`  | `upload_used`            | Upload ID was already claimed by another submission.                     |
| `410`  | `upload_expired`         | Upload expired (1 hour) before being attached to a submission.           |
| `413`  | `request_too_large`      | JSON body or uploaded file exceeds its configured size limit.            |
| `415`  | `unsupported_media_type` | JSON endpoint called without `Content-Type: application/json`.           |
| `415`  | `unsupported_attachment` | Uploaded file is not a supported image or UTF-8 text file.               |
| `429`  | `rate_limited`           | Auth attempt limit, concurrent stream limit, or 16 active replies limit. |
| `500`  | `internal`               | Unexpected worker error; check the worker logs before retrying.          |

## Clients and examples

### TypeScript / JavaScript (`@poppet/api/client`)

`@poppet/api/client` exports a typed `fetch` client with zero runtime
dependencies:

```ts
import { ApiError, createClient } from "@poppet/api/client";

const client = createClient({
  baseUrl: "https://poppet.example",
  token: process.env.POPPET_API_TOKEN,
});

const receipt = await client.submit({
  id: crypto.randomUUID(),
  sessionId: null,
  text: "What is on my schedule today?",
});

const summary = await client.summary(receipt.sessionId);
```

Failed requests throw `ApiError` with `.status`, `.code`, and `.message`.
Effect programs can alternatively derive a schema-validated client with
`HttpApiClient.make(Api)` using `Api` from `@poppet/api/contract`.

### Other languages

Generate a typed client for Swift, Go, Python, or other languages from
`GET /api/v1/openapi.json` (or [`packages/api/openapi.json`](../packages/api/openapi.json)).

### `curl` quickstart

```sh
export POPPET_URL="https://poppet.example"
export POPPET_TOKEN="poppet_..."

# 1. Start a new conversation
SUBMISSION_ID=$(uuidgen | tr '[:upper:]' '[:lower:]')
curl -sS -X POST "$POPPET_URL/api/v1/submissions" \
  -H "Authorization: Bearer $POPPET_TOKEN" \
  -H "Content-Type: application/json" \
  -d "{\"id\":\"$SUBMISSION_ID\",\"sessionId\":null,\"text\":\"Hello Poppet!\"}"

# 2. Stream changes for that session
curl -sSN "$POPPET_URL/api/v1/sessions/<sessionId>/events?mode=changes" \
  -H "Authorization: Bearer $POPPET_TOKEN"

# 3. Upload a file and attach it to a follow-up message
UPLOAD_ID=$(curl -sS -X POST "$POPPET_URL/api/v1/uploads?name=notes.txt" \
  -H "Authorization: Bearer $POPPET_TOKEN" \
  -H "Content-Type: application/octet-stream" \
  --data-binary @notes.txt | jq -r '.id')

# 4. List pending approvals and approve one
curl -sS "$POPPET_URL/api/v1/approvals" \
  -H "Authorization: Bearer $POPPET_TOKEN"

curl -sS -X POST "$POPPET_URL/api/v1/approvals/<approvalId>" \
  -H "Authorization: Bearer $POPPET_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"decision":"approved"}'
```

## Limits and timeouts

These defaults apply unless overridden in `config.json` (see
[configuration](configuration.md#timeouts-and-limits)):

| Limit / timeout                 | Default    | Setting                        |
| ------------------------------- | ---------- | ------------------------------ |
| JSON request body size          | 256 KiB    | `limits.webChatBodyBytes`      |
| JSON request body timeout       | 10 seconds | `timeouts.webRequestSeconds`   |
| File upload timeout             | 60 seconds | `timeouts.webUploadSeconds`    |
| Image attachment size           | 5 MiB      | `limits.imageBytes`            |
| Text attachment size            | 64 KiB     | `limits.textFileBytes`         |
| Attachments per message         | 4          | `limits.attachmentsPerMessage` |
| Concurrent open event streams   | 32         | `limits.webChatStreams`        |
| Concurrent active replies       | 16         | Fixed                          |
| Auth attempts per IP per minute | 10         | `limits.webAuthClientAttempts` |
| Auth attempts total per minute  | 60         | `limits.webAuthTotalAttempts`  |
| Cookie session lifetime         | 12 hours   | `timeouts.webSessionSeconds`   |
| Concurrent cookie sessions      | 32         | `limits.webSessions`           |
| Unused upload lifetime          | 1 hour     | Fixed                          |
