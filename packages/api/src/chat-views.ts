import { ActionApproval } from "@poppet/agent";
import { formatApprovalPrompt } from "@poppet/gateway";
import { outputText } from "@poppet/provider";
import { decodeRows } from "@poppet/store";
import type { Approval, Store, StoredMessage } from "@poppet/store";
import { Effect, Schema } from "effect";
import type { SqlClient } from "effect/sql";

import { NotFound } from "#src/contract";
import { pageLimit, summaryTextLength } from "#src/protocol";
import type {
  ActiveReply,
  ChatApproval,
  ChatMessage,
  ChatSession,
  ChatSnapshot,
  MessagePage,
  MessagePageQuery,
  Receipt,
  SessionSummary,
} from "#src/protocol";

export const ReceiptRow = Schema.Struct({
  id: Schema.String,
  sessionId: Schema.String,
  fingerprint: Schema.String,
  status: Schema.Literals(["accepted", "completed", "failed", "interrupted"]),
  error: Schema.NullOr(Schema.String),
});

export const toReceipt = ({ id, sessionId, status, error }: typeof ReceiptRow.Type): Receipt => ({
  id,
  sessionId,
  status,
  error,
});

/** A reply that is still being written. */
export interface LiveReply {
  readonly id: string;
  readonly input: string;
  text: string;
  readonly previousMessageId: number;
}

export interface ApprovalEntry {
  readonly card: ChatApproval;
  readonly runId: string;
  readonly callId: string;
}

export const summary = (session: ChatSession): ChatSession => ({
  id: session.id,
  title: session.title,
  provider: session.provider,
  model: session.model,
  updatedAt: session.updatedAt,
});

export const approvalCard = (approval: Approval) =>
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

/** Reads a conversation as clients see it, joining saved messages with the reply in progress. */
export const chatViews = (
  sql: SqlClient.SqlClient,
  store: Store["Service"],
  active: ReadonlyMap<string, LiveReply>,
) => {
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

  const sessionReceipts = (id: string) =>
    sql`SELECT * FROM web_chat_submissions WHERE session_id = ${id} ORDER BY rowid`.pipe(
      decodeRows(ReceiptRow),
      Effect.map((rows) => rows.map(toReceipt)),
    );

  const activeReply = (id: string): ActiveReply => {
    const running = active.get(id);

    return running ? { id: running.id, input: running.input, text: running.text } : null;
  };

  const snapshot = (id: string) =>
    Effect.gen(function* () {
      const session = yield* requireSession(id);
      const messages = yield* store.messages(id);
      const receipts = yield* sessionReceipts(id);
      const reply = activeReply(id);

      return {
        session: summary(session),
        messages: visibleMessages(id, messages, yield* approvalCards(id)),
        receipts,
        active: reply,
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

  return {
    requireSession,
    approvalCards,
    visibleMessages,
    sessionReceipts,
    activeReply,
    page,
    snapshot,
    summarize,
  };
};

export type ChatViews = ReturnType<typeof chatViews>;
