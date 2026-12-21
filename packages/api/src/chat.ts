import { createHash, randomBytes, randomUUID } from "node:crypto";

import {
  ActionApproval,
  Agent,
  AgentError,
  ChatSettings,
  formatConversation,
  identifyAttachment,
  summarizeRequest,
} from "@poppet/agent";
import type { AttachmentInput } from "@poppet/agent";
import { AppConfig } from "@poppet/config";
import { formatApprovalPrompt, gatewaySchema } from "@poppet/gateway";
import { memorySchema } from "@poppet/memory";
import { outputText } from "@poppet/provider";
import { Store, StoreError, decodeRow, decodeRows, migrate, packageSchema } from "@poppet/store";
import type { Approval, StoredMessage } from "@poppet/store";
import { taskSchema } from "@poppet/tasks";
import {
  Clock,
  Cause,
  Context,
  Effect,
  Exit,
  Fiber,
  Layer,
  Schema,
  Semaphore,
  Stream,
} from "effect";
import { SqlClient } from "effect/sql";

import {
  Conflict,
  Gone,
  InvalidRequest,
  NotFound,
  RateLimited,
  RequestTooLarge,
  UnsupportedMediaType,
} from "#src/contract";
import { ListApi, ListApiLive } from "#src/lists";
import { pageLimit, summaryTextLength } from "#src/protocol";
import type {
  DecisionResult,
  ActiveReply,
  StreamEvent,
  Upload,
  ChatMessage,
  MessagePage,
  MessagePageQuery,
  SessionSummary,
  SessionList,
  ChatApproval,
  InboxApproval,
  ChatSession,
  ChatSnapshot,
  Receipt,
  Submission,
} from "#src/protocol";

const ReceiptRow = Schema.Struct({
  id: Schema.String,
  sessionId: Schema.String,
  fingerprint: Schema.String,
  status: Schema.Literals(["accepted", "completed", "failed", "interrupted"]),
  error: Schema.NullOr(Schema.String),
});

const toReceipt = ({ id, sessionId, status, error }: typeof ReceiptRow.Type): Receipt => ({
  id,
  sessionId,
  status,
  error,
});

export const webSchema = packageSchema("web_chat_migrations", {
  "1_submissions": [
    `CREATE TABLE web_chat_submissions (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES sessions(id),
      fingerprint TEXT NOT NULL,
      status TEXT NOT NULL,
      error TEXT
    ) STRICT`,
    "CREATE INDEX web_chat_session ON web_chat_submissions(session_id)",
  ],
  "2_session_removal": [
    `CREATE TRIGGER detach_web_chat_sessions BEFORE DELETE ON sessions
    BEGIN
      DELETE FROM web_chat_submissions WHERE session_id = OLD.id;
    END`,
  ],
  "3_api_tokens": [
    `CREATE TABLE api_tokens (
      name TEXT PRIMARY KEY,
      token_hash TEXT NOT NULL UNIQUE,
      created_at INTEGER NOT NULL,
      last_used_at INTEGER
    ) STRICT`,
  ],
  "4_api_uploads": [
    `CREATE TABLE api_uploads (
      id TEXT PRIMARY KEY,
      owner TEXT NOT NULL,
      name TEXT NOT NULL,
      media_type TEXT NOT NULL,
      size INTEGER NOT NULL,
      sha256 TEXT NOT NULL,
      body BLOB,
      created_at INTEGER NOT NULL,
      submission_id TEXT
    ) STRICT`,
    "CREATE INDEX api_uploads_submission ON api_uploads(submission_id)",
    "CREATE INDEX api_uploads_created ON api_uploads(created_at)",
    `CREATE TRIGGER remove_api_uploads AFTER DELETE ON web_chat_submissions
    BEGIN
      DELETE FROM api_uploads WHERE submission_id = OLD.id;
    END`,
  ],
});

/** Who made a request: the web access-key holder or a named API token. */
export interface Caller {
  readonly adapter: "web" | "api";
  readonly senderId: string;
}

export const webCaller: Caller = { adapter: "web", senderId: "access-key holder" };

const ownerOf = (caller: Caller) => `${caller.adapter}:${caller.senderId}`;

interface RunningReply {
  id: string;
  input: string;
  text: string;
  previousMessageId: number;
  fiber: Fiber.Fiber<void> | null;
}

// What a changes-mode client has seen. Messages only grow, so the newest one sent stands for all
// of them. Everything that can change in place is kept as a hash.
interface ApprovalEntry {
  readonly card: ChatApproval;
  readonly runId: string;
  readonly callId: string;
}

interface StreamState {
  readonly lastMessageId: number;
  readonly cards: ReadonlyMap<string, string>;
  readonly receipts: ReadonlyMap<string, string>;
  readonly active: string;
  readonly session: string;
}

const streamStateLimit = 1024;
const uploadLifetime = 60 * 60 * 1000;
const streamMessageLimit = 200;

const digest = (value: ChatSession | ChatApproval | Receipt | ActiveReply) =>
  createHash("sha256").update(JSON.stringify(value)).digest("base64url");

const cardDigests = (cards: ReadonlyMap<string, ApprovalEntry>) =>
  new Map([...cards.values()].map(({ card }) => [card.id, digest(card)]));

const summary = (session: ChatSession): ChatSession => ({
  id: session.id,
  title: session.title,
  provider: session.provider,
  model: session.model,
  updatedAt: session.updatedAt,
});

const approvalCard = (approval: Approval) =>
  Effect.gen(function* () {
    const request = yield* Schema.decodeUnknownEffect(ActionApproval)(approval.request);

    const prompt = formatApprovalPrompt({
      requestId: approval.id,
      approval: request,
      expiresAt: approval.expiresAt,
      expiresAfterSeconds: (approval.expiresAt - approval.createdAt) / 1000,
    });

    return {
      id: approval.id,
      title: prompt.title,
      summary: prompt.summary,
      fields: prompt.fields,
      ...(prompt.args && { args: prompt.args }),
      ...(prompt.codeBlock && { codeBlock: prompt.codeBlock }),
      ...(prompt.truncated && { details: prompt.canonicalPayload }),
      state: approval.state,
      actor: approval.decidedBy
        ? `${approval.decidedBy.adapter} (${approval.decidedBy.senderId})`
        : null,
    } satisfies ChatApproval;
  });

const makeWebChat = Effect.gen(function* () {
  const store = yield* Store;
  const agent = yield* Agent;
  const config = yield* AppConfig;
  const sql = yield* SqlClient.SqlClient;
  const scope = yield* Effect.scope;
  const submissions = yield* Semaphore.make(1);
  const active = new Map<string, RunningReply>();
  const policy = yield* ChatSettings;

  yield* migrate(taskSchema);
  yield* migrate(gatewaySchema);
  yield* migrate(memorySchema);
  yield* migrate(webSchema);
  yield* sql`UPDATE web_chat_submissions SET
    status = COALESCE((SELECT status FROM runs WHERE runs.id = web_chat_submissions.id AND status IN ('completed', 'failed', 'interrupted')), 'interrupted'),
    error = CASE WHEN EXISTS (SELECT 1 FROM runs WHERE runs.id = web_chat_submissions.id AND status = 'completed') THEN NULL
      ELSE 'Worker restarted. Inspect the conversation before sending again.' END
    WHERE status = 'accepted' AND id NOT IN (
      SELECT a.run_id FROM approvals a JOIN tool_calls c USING(run_id, call_id)
      WHERE c.status = 'pending' AND a.state IN ('pending','approved','denied')
    )`;

  // Runs that were running have saved their attachments or will not resume, so used bodies go.
  yield* sql`UPDATE api_uploads SET body = NULL WHERE submission_id IS NOT NULL`;

  const removeExpiredUploads = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    yield* sql`DELETE FROM api_uploads
      WHERE submission_id IS NULL AND created_at <= ${now - uploadLifetime}`;
  });

  yield* removeExpiredUploads;

  yield* removeExpiredUploads.pipe(
    Effect.catchCause(Effect.logError),
    Effect.delay("1 minute"),
    Effect.forever,
    Effect.forkScoped,
  );

  const receipt = (id: string) =>
    sql`SELECT * FROM web_chat_submissions WHERE id = ${id}`.pipe(decodeRow(ReceiptRow));

  const requireSession = (id: string) =>
    Effect.flatMap(store.session(id), (session) =>
      session
        ? Effect.succeed(session)
        : Effect.fail(new NotFound({ code: "not_found", message: "Conversation not found." })),
    );

  // Approval cards for web-started runs in a session, keyed by run and tool call.
  const approvalCards = (id: string, runIds?: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      const cards = new Map<string, ApprovalEntry>();

      if (runIds?.length === 0) {
        return cards;
      }

      const ids = yield* sql<{
        id: string;
      }>`SELECT a.id FROM approvals a JOIN web_chat_submissions w ON a.run_id = w.id
        WHERE w.session_id = ${id} ${runIds === undefined ? sql`` : sql`AND ${sql.in("a.run_id", runIds)}`}`;

      for (const row of ids) {
        const approval = yield* store.approval(row.id);

        if (approval) {
          cards.set(JSON.stringify([approval.runId, approval.callId]), {
            card: yield* approvalCard(approval),
            runId: approval.runId,
            callId: approval.callId,
          });
        }
      }

      return cards;
    });

  // The messages a person sees: user input and assistant replies with text or approval cards.
  // A running reply's saved steps stay hidden, because its live text is shown separately.
  const visibleMessages = (
    id: string,
    entries: ReadonlyArray<StoredMessage>,
    cards: ReadonlyMap<string, ApprovalEntry>,
  ) => {
    const running = active.get(id);

    return entries.flatMap<ChatMessage>((entry) => {
      if (entry.message.role === "user") {
        const files = entry.message.attachments ?? [];

        return [
          {
            id: entry.id,
            runId: entry.runId,
            role: "user",
            text: entry.message.text,
            ...(files.length > 0 && {
              attachments: files.map(({ name, mediaType, size }) => ({ name, mediaType, size })),
            }),
          },
        ];
      }

      if (entry.message.role !== "assistant") {
        return [];
      }

      if (running && entry.runId === running.id && entry.id > running.previousMessageId) {
        return [];
      }

      const text = outputText(entry.message.output);

      const approvals = entry.message.output.flatMap((part) =>
        part.type === "tool-call"
          ? (cards.get(JSON.stringify([entry.runId, part.callId]))?.card ?? [])
          : [],
      );

      if (!text.trim() && !approvals.length) {
        return [];
      }

      return [
        {
          id: entry.id,
          runId: entry.runId,
          role: "assistant",
          text,
          ...(approvals.length && { approvals }),
        },
      ];
    });
  };

  const snapshot = (id: string) =>
    Effect.gen(function* () {
      const session = yield* requireSession(id);
      const messages = yield* store.messages(id);

      const receipts =
        yield* sql`SELECT * FROM web_chat_submissions WHERE session_id = ${id} ORDER BY rowid`.pipe(
          decodeRows(ReceiptRow),
        );

      const running = active.get(id);

      return {
        session: summary(session),
        messages: visibleMessages(id, messages, yield* approvalCards(id)),
        receipts: receipts.map(toReceipt),
        active: running ? { id: running.id, input: running.input, text: running.text } : null,
      } satisfies ChatSnapshot;
    });

  // Reads a bounded window of stored messages. Hidden steps such as tool results count toward
  // the window, so a long tool sequence returns a short page and a cursor rather than scanning on.
  const recentMessages = (id: string, before: number | null, rows: number) =>
    Effect.gen(function* () {
      const entries = yield* store.messagesBefore(id, before, rows).pipe(
        Effect.catchIf(
          (error) => error.reason === "not-found",
          () => Effect.fail(new NotFound({ code: "not_found", message: "Message not found." })),
        ),
      );

      const runIds = [
        ...new Set(entries.flatMap((entry) => (entry.runId === null ? [] : [entry.runId]))),
      ];

      return {
        entries,
        visible: visibleMessages(id, entries, yield* approvalCards(id, runIds)),
      };
    });

  const page = (id: string, query: MessagePageQuery) =>
    Effect.gen(function* () {
      yield* requireSession(id);
      const limit = query.limit ?? pageLimit.fallback;
      const rows = limit * 4;
      const { entries, visible } = yield* recentMessages(id, query.before ?? null, rows);
      const messages = visible.slice(0, limit);

      // More visible messages than fit: continue after the last one returned. A full window with
      // room left: older rows remain, so continue after the oldest row read.
      const nextBefore =
        visible.length > limit
          ? (messages.at(-1)?.id ?? null)
          : entries.length === rows
            ? (entries.at(-1)?.id ?? null)
            : null;

      return { messages, nextBefore } satisfies MessagePage;
    });

  const summarize = (id: string) =>
    Effect.gen(function* () {
      const session = yield* requireSession(id);
      const { visible } = yield* recentMessages(id, null, 50);
      const reply = visible.find((message) => message.role === "assistant" && message.text.trim());
      yield* store.expireApprovals;

      const [pending] = yield* sql<{
        readonly id: string;
      }>`SELECT a.id FROM approvals a JOIN runs r ON r.id = a.run_id
        WHERE r.session_id = ${id} AND a.state = 'pending' ORDER BY a.created_at LIMIT 1`;

      const approval = pending ? yield* store.approval(pending.id) : null;

      const [inProgress] = yield* sql<{
        readonly found: number;
      }>`SELECT 1 AS found FROM runs WHERE session_id = ${id} AND status IN ('pending', 'running')
        LIMIT 1`;

      const [latest] =
        yield* sql`SELECT * FROM web_chat_submissions WHERE session_id = ${id} ORDER BY rowid DESC LIMIT 1`.pipe(
          decodeRows(ReceiptRow),
        );

      return {
        session: summary(session),
        latestReply: reply
          ? {
              id: reply.id,
              text: reply.text.slice(0, summaryTextLength),
              truncated: reply.text.length > summaryTextLength,
            }
          : null,
        pendingApproval: approval ? yield* approvalCard(approval) : null,
        reply: approval ? "waiting" : active.has(id) || inProgress ? "running" : "idle",
        latestReceipt: latest ? toReceipt(latest) : null,
      } satisfies SessionSummary;
    });

  const sessionReceipts = (id: string) =>
    sql`SELECT * FROM web_chat_submissions WHERE session_id = ${id} ORDER BY rowid`.pipe(
      decodeRows(ReceiptRow),
      Effect.map((rows) => rows.map(toReceipt)),
    );

  const activeReply = (id: string): ActiveReply => {
    const running = active.get(id);

    return running ? { id: running.id, input: running.input, text: running.text } : null;
  };

  // Changes-mode clients resume by event ID. Each ID names what its client has seen, as hashes,
  // in a bounded cache. IDs from before a restart carry another boot prefix, so they miss.
  const streamBoot = randomBytes(6).toString("hex");
  let streamSequence = 0;

  const streamStates = new Map<
    string,
    { readonly sessionId: string; readonly state: StreamState }
  >();

  const rememberStream = (sessionId: string, state: StreamState) => {
    const eventId = `${streamBoot}-${++streamSequence}`;
    streamStates.set(eventId, { sessionId, state });

    for (const key of streamStates.keys()) {
      if (streamStates.size <= streamStateLimit) {
        break;
      }

      streamStates.delete(key);
    }

    return eventId;
  };

  const recallStream = (sessionId: string, eventId: string | null) => {
    const saved = eventId === null ? undefined : streamStates.get(eventId);

    if (eventId === null || saved?.sessionId !== sessionId) {
      return null;
    }

    // Keep recently used states, so an open stream's own ID is the last to be dropped.
    streamStates.delete(eventId);
    streamStates.set(eventId, saved);

    return saved.state;
  };

  const streamSnapshot = (id: string) =>
    Effect.gen(function* () {
      const session = summary(yield* requireSession(id));
      const first = yield* page(id, {});
      const receipts = yield* sessionReceipts(id);
      const reply = activeReply(id);

      const state: StreamState = {
        lastMessageId: first.messages[0]?.id ?? 0,
        cards: cardDigests(yield* approvalCards(id)),
        receipts: new Map(receipts.map((receipt) => [receipt.id, digest(receipt)])),
        active: digest(reply),
        session: digest(session),
      };

      const event: StreamEvent = {
        type: "snapshot",
        session,
        page: first,
        receipts,
        active: reply,
      };

      return { events: [event], state };
    });

  // The changes since `previous`, or null when they are too many to send one by one.
  const streamChanges = (id: string, previous: StreamState) =>
    Effect.gen(function* () {
      const events: Array<StreamEvent> = [];
      const session = summary(yield* requireSession(id));

      if (digest(session) !== previous.session) {
        events.push({ type: "session", session });
      }

      const entries = yield* store.messagesAfter(
        id,
        previous.lastMessageId,
        streamMessageLimit + 1,
      );

      if (entries.length > streamMessageLimit) {
        return null;
      }

      const cards = yield* approvalCards(id);
      const added = visibleMessages(id, entries, cards);

      const sent = new Set(
        added.flatMap((message) => message.approvals ?? []).map((card) => card.id),
      );

      const lastMessageId = Math.max(previous.lastMessageId, ...added.map((message) => message.id));
      events.push(...added.map((message) => ({ type: "message" as const, message })));

      for (const { card, runId, callId } of cards.values()) {
        if (sent.has(card.id) || previous.cards.get(card.id) === digest(card)) {
          continue;
        }

        const [owner] = yield* sql<{ readonly id: number }>`SELECT m.id FROM messages m,
            json_each(m.payload, '$.output') o
          WHERE m.session_id = ${id} AND m.run_id = ${runId}
            AND json_extract(o.value, '$.callId') = ${callId}`;

        // A card on a message the client has not been sent arrives with that message later.
        if (owner && owner.id <= lastMessageId) {
          events.push({ type: "approval", messageId: owner.id, card });
        }
      }

      const receipts = yield* sessionReceipts(id);

      for (const receipt of receipts) {
        if (previous.receipts.get(receipt.id) !== digest(receipt)) {
          events.push({ type: "receipt", receipt });
        }
      }

      const reply = activeReply(id);

      if (digest(reply) !== previous.active) {
        events.push({ type: "active", active: reply });
      }

      const state: StreamState = {
        lastMessageId,
        cards: cardDigests(cards),
        receipts: new Map(receipts.map((receipt) => [receipt.id, digest(receipt)])),
        active: digest(reply),
        session: digest(session),
      };

      return { events, state };
    });

  /**
   * Moves a changes-mode stream on from `eventId`. Returns the events to send and the ID that
   * names the client's state after them. An unknown ID, or too many changes, starts over with a
   * snapshot.
   */
  const advanceStream = (id: string, eventId: string | null) =>
    Effect.gen(function* () {
      const previous = recallStream(id, eventId);

      const changes =
        previous === null
          ? null
          : yield* streamChanges(id, previous).pipe(
              Effect.catchIf(
                (error) => error instanceof StoreError && error.reason === "not-found",
                () => Effect.succeed(null),
              ),
            );

      if (eventId !== null && changes?.events.length === 0) {
        return { events: changes.events, eventId };
      }

      const next = changes ?? (yield* streamSnapshot(id));

      return { events: next.events, eventId: rememberStream(id, next.state) };
    });

  const marker = (id: string) =>
    Effect.gen(function* () {
      const [row] = yield* sql<{
        readonly updatedAt: number | null;
        readonly title: string | null;
        readonly titleSource: string | null;
        readonly lastMessage: number | null;
        readonly approvals: string | null;
        readonly statuses: string | null;
      }>`SELECT
        (SELECT updated_at FROM sessions WHERE id = ${id}) AS updatedAt,
        (SELECT title FROM sessions WHERE id = ${id}) AS title,
        (SELECT title_source FROM sessions WHERE id = ${id}) AS titleSource,
        (SELECT MAX(id) FROM messages WHERE session_id = ${id}) AS lastMessage,
        (SELECT group_concat(a.id || a.state) FROM approvals a JOIN web_chat_submissions w ON w.id=a.run_id WHERE w.session_id=${id}) AS approvals,
        (SELECT group_concat(status) FROM web_chat_submissions WHERE session_id = ${id}) AS statuses`;

      const running = active.get(id);

      return JSON.stringify([
        row?.updatedAt ?? null,
        row?.title ?? null,
        row?.titleSource ?? null,
        row?.lastMessage ?? null,
        row?.statuses ?? null,
        row?.approvals ?? null,
        running ? [running.id, running.text.length] : null,
      ]);
    });

  const start = (
    sessionId: string,
    id: string,
    text: string,
    resumed: boolean,
    attachments: ReadonlyArray<AttachmentInput> = [],
  ) =>
    Effect.gen(function* () {
      const previousMessageId = resumed
        ? ((yield* sql<{
            lastId: number;
          }>`SELECT MAX(id) AS last_id FROM messages WHERE run_id = ${id}`)[0]?.lastId ?? 0)
        : 0;

      const running: RunningReply = { id, input: text, previousMessageId, text: "", fiber: null };
      active.set(sessionId, running);

      let waiting = false;
      const options = { runId: id, approvalRequester: { surface: "web" } };

      const stream = resumed
        ? agent.resume(id, options)
        : agent.send(sessionId, text, {
            ...options,
            ...(attachments.length > 0 && { attachments }),
          });

      const execute = stream.pipe(
        Stream.runForEach((event) =>
          Effect.sync(() => {
            if (event.type === "waiting") {
              waiting = true;
            }

            if (event.type === "text-delta") {
              running.text += event.text;
            }
          }),
        ),
        Effect.onExit((exit) =>
          Effect.gen(function* () {
            // The run saved its attachments before it started, so the uploaded copies can go.
            yield* sql`UPDATE api_uploads SET body = NULL WHERE submission_id = ${id}`;

            if (waiting) {
              return;
            }

            const status = Exit.isSuccess(exit)
              ? "completed"
              : Cause.hasInterrupts(exit.cause)
                ? "interrupted"
                : "failed";

            let error: string | null = null;

            if (status === "interrupted") {
              error = "Reply stopped. It will not restart automatically.";
            }

            if (status === "failed") {
              error = "The reply failed. Run poppet chat show for details.";
            }

            yield* sql`UPDATE web_chat_submissions SET status = ${status}, error = ${error} WHERE id = ${id}`;
          }).pipe(Effect.ensuring(Effect.sync(() => active.delete(sessionId)))),
        ),
        Effect.catchCause(() => Effect.void),
      );

      running.fiber = yield* execute.pipe(Effect.interruptible, Effect.forkIn(scope));
    });

  const reconcile = submissions.withPermit(
    Effect.gen(function* () {
      yield* store.expireApprovals;

      const rows = yield* sql<{
        id: string;
        sessionId: string;
        status: string;
      }>`SELECT w.id,w.session_id,r.status FROM web_chat_submissions w JOIN runs r ON w.id=r.id WHERE w.status='accepted' AND EXISTS (SELECT 1 FROM approvals a WHERE a.run_id=w.id AND a.state != 'pending')`;

      for (const row of rows) {
        if (active.has(row.sessionId)) {
          continue;
        }

        if (row.status === "running") {
          const latest = yield* store.latestApproval(row.id);

          if (active.size < 16 && (latest?.state === "approved" || latest?.state === "denied")) {
            yield* start(row.sessionId, row.id, "", true);
          }
        } else if (
          row.status === "failed" ||
          row.status === "interrupted" ||
          row.status === "completed"
        ) {
          yield* sql`UPDATE web_chat_submissions SET status=${row.status},error=${row.status === "completed" ? null : "Reply ended. See the approval for details."} WHERE id=${row.id}`;
        }
      }
    }),
  );

  yield* reconcile.pipe(
    Effect.catchCause(Effect.logError),
    Effect.delay("500 millis"),
    Effect.forever,
    Effect.forkScoped,
  );

  const inbox = Effect.gen(function* () {
    yield* store.expireApprovals;

    return yield* Effect.forEach(yield* store.pendingApprovals, (approval) =>
      Effect.gen(function* () {
        const source = formatConversation(approval.requester);
        const run = yield* store.run(approval.runId);
        const session = run && (yield* store.session(run.sessionId));

        return {
          card: yield* approvalCard(approval),
          action: summarizeRequest(approval),
          conversation: session ? `${source} · ${session.title || session.id}` : source,
          expiresAt: approval.expiresAt,
        } satisfies InboxApproval;
      }),
    );
  });

  const decide = (id: string, decision: "approved" | "denied", caller: Caller) =>
    Effect.gen(function* () {
      const approval = yield* store.approval(id);

      if (!approval) {
        return yield* new NotFound({ code: "not_found", message: "Approval not found." });
      }

      yield* store.decideApproval(id, {
        decision,
        adapter: caller.adapter,
        senderId: caller.senderId,
        at: yield* Clock.currentTimeMillis,
      });
      yield* store.expireApprovals;

      const state = (yield* store.approval(id))?.state;

      return (state === undefined ? {} : { state }) satisfies DecisionResult;
    });

  /** Saves one file for a later submission, after checking it as an attachment. */
  const upload = (caller: Caller, name: string, body: Uint8Array) =>
    Effect.gen(function* () {
      yield* removeExpiredUploads;

      const identified = yield* Effect.try({
        try: () => identifyAttachment({ name, body }, policy),
        catch: (error) =>
          error instanceof AgentError && error.tooLarge
            ? new RequestTooLarge({ code: "request_too_large", message: error.message })
            : new UnsupportedMediaType({
                code: "unsupported_attachment",
                message: error instanceof AgentError ? error.message : "Unsupported file.",
              }),
      });

      const id = randomUUID();
      const createdAt = yield* Clock.currentTimeMillis;
      const sha256 = createHash("sha256").update(body).digest("hex");

      yield* sql`INSERT INTO api_uploads
        (id, owner, name, media_type, size, sha256, body, created_at)
        VALUES (${id}, ${ownerOf(caller)}, ${identified.name}, ${identified.mediaType},
          ${body.length}, ${sha256}, ${body}, ${createdAt})`;

      return {
        id,
        name: identified.name,
        mediaType: identified.mediaType,
        size: body.length,
        expiresAt: createdAt + uploadLifetime,
      } satisfies Upload;
    });

  // The caller's uploads for a submission, in the order given.
  const submissionUploads = (caller: Caller, ids: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      if (ids.length > policy.attachmentsPerMessage || new Set(ids).size !== ids.length) {
        return yield* new InvalidRequest({
          code: "invalid_request",
          message: `Attach at most ${policy.attachmentsPerMessage} different files to one message.`,
        });
      }

      const rows =
        ids.length === 0
          ? []
          : yield* sql<{
              readonly id: string;
              readonly owner: string;
              readonly name: string;
              readonly sha256: string;
              readonly createdAt: number;
              readonly submissionId: string | null;
              readonly body: Uint8Array | null;
            }>`SELECT id, owner, name, sha256, created_at, submission_id, body
              FROM api_uploads WHERE ${sql.in("id", ids)}`;

      const owner = ownerOf(caller);

      return yield* Effect.forEach(ids, (id) => {
        const row = rows.find((candidate) => candidate.id === id);

        // Another client's upload reads as missing, so its existence does not leak.
        return row && row.owner === owner
          ? Effect.succeed(row)
          : Effect.fail(new NotFound({ code: "not_found", message: "Upload not found." }));
      });
    });

  const submit = (input: Submission, caller: Caller = webCaller) =>
    Effect.gen(function* () {
      const uploads = yield* submissionUploads(caller, input.attachments ?? []);

      // File hashes join the fingerprint, so a retry that uploads the same files again matches.
      const fingerprint = createHash("sha256")
        .update(
          JSON.stringify(
            uploads.length === 0
              ? [input.sessionId, input.text]
              : [input.sessionId, input.text, uploads.map((upload) => upload.sha256)],
          ),
        )
        .digest("hex");

      const existing = yield* receipt(input.id);

      if (existing) {
        if (existing.fingerprint !== fingerprint) {
          return yield* new Conflict({
            code: "submission_conflict",
            message: "This submission ID already belongs to another message.",
          });
        }

        return toReceipt(existing);
      }

      const now = yield* Clock.currentTimeMillis;

      if (uploads.some((upload) => upload.submissionId !== null)) {
        return yield* new Conflict({
          code: "upload_used",
          message: "An upload was already sent with another message. Upload the file again.",
        });
      }

      if (uploads.some((upload) => upload.createdAt <= now - uploadLifetime || !upload.body)) {
        return yield* new Gone({
          code: "upload_expired",
          message: "An upload expired. Upload the file again.",
        });
      }

      if (input.sessionId && active.has(input.sessionId)) {
        return yield* new Conflict({
          code: "busy",
          message: "Wait for the current reply or stop it before sending.",
        });
      }

      if (active.size >= 16) {
        return yield* new RateLimited({
          code: "rate_limited",
          message: "Too many active conversations. Wait for a reply to finish.",
        });
      }

      const model = config.model;

      if (!input.sessionId && !model) {
        return yield* new Conflict({
          code: "model_not_set",
          message: "Set a model in Poppet's config.json first.",
        });
      }

      const accepted = yield* sql.withTransaction(
        Effect.gen(function* () {
          const session = input.sessionId
            ? yield* store.session(input.sessionId)
            : yield* store.createSession(config.provider, model ?? "");

          if (!session) {
            return yield* new NotFound({ code: "not_found", message: "Conversation not found." });
          }

          const runs = yield* store.runs(session.id);

          if (
            runs.some(
              (run) =>
                run.status === "pending" || run.status === "running" || run.status === "waiting",
            )
          ) {
            return yield* new Conflict({
              code: "busy",
              message: "This conversation already has a reply in progress.",
            });
          }

          yield* sql`INSERT INTO web_chat_submissions (id, session_id, fingerprint, status) VALUES (${input.id}, ${session.id}, ${fingerprint}, 'accepted')`;

          if (uploads.length > 0) {
            const claimed = yield* sql<{ readonly id: string }>`UPDATE api_uploads
              SET submission_id = ${input.id}
              WHERE ${sql.in(
                "id",
                uploads.map((upload) => upload.id),
              )} AND submission_id IS NULL
              RETURNING id`;

            if (claimed.length !== uploads.length) {
              return yield* new Conflict({
                code: "upload_used",
                message: "An upload was already sent with another message. Upload the file again.",
              });
            }
          }

          return {
            id: input.id,
            sessionId: session.id,
            status: "accepted",
            error: null,
          } satisfies Receipt;
        }),
      );

      yield* start(
        accepted.sessionId,
        input.id,
        input.text,
        false,
        uploads.map((upload) => ({ name: upload.name, body: upload.body ?? new Uint8Array() })),
      );

      return accepted;
    }).pipe((effect) => submissions.withPermit(effect), Effect.uninterruptible);

  const stop = (id: string) =>
    submissions
      .withPermit(Effect.sync(() => active.get(id)?.fiber))
      .pipe(Effect.flatMap((fiber) => (fiber ? Fiber.interrupt(fiber) : Effect.void)));

  const remove = (id: string) =>
    Effect.gen(function* () {
      const busy = new Conflict({
        code: "busy",
        message: "Stop the current reply before deleting this conversation.",
      });

      if (!(yield* store.session(id))) {
        return yield* new NotFound({ code: "not_found", message: "Conversation not found." });
      }

      if (active.has(id)) {
        return yield* busy;
      }

      yield* store
        .deleteSessions([id])
        .pipe(Effect.mapError((error) => (error.reason === "conflict" ? busy : error)));
    }).pipe((effect) => submissions.withPermit(effect));

  const sessions = (source: string) =>
    sql<ChatSession>`SELECT id, title, provider, model, updated_at FROM sessions
      ${source === "all" ? sql`` : sql`WHERE origin = ${source}`}
      ORDER BY updated_at DESC, created_at, id`;

  const sessionList = (source: string) =>
    Effect.gen(function* () {
      const origins = yield* sql<{ readonly origin: string }>`SELECT DISTINCT origin FROM sessions
        WHERE origin GLOB 'gateway:*' ORDER BY origin`;

      return {
        sessions: yield* sessions(source),
        gateways: origins.map(({ origin }) => origin.slice("gateway:".length)),
      } satisfies SessionList;
    });

  return {
    advanceStream,
    decide,
    upload,
    uploadLimit: Math.max(policy.imageBytes, policy.textFileBytes),
    inbox,
    page,
    summarize,
    remove,
    lists: yield* ListApi,
    sessions: sessions("all"),
    sessionList,
    snapshot,
    marker,
    submit,
    stop,
    receipt: (id: string) =>
      receipt(id).pipe(Effect.map((value) => (value ? toReceipt(value) : null))),
  };
});

export class WebChat extends Context.Service<WebChat, Effect.Success<typeof makeWebChat>>()(
  "poppet/WebChat",
) {}

export const WebChatLive = Layer.effect(WebChat, makeWebChat).pipe(Layer.provide(ListApiLive));
