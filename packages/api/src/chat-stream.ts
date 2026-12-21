import { createHash, randomBytes } from "node:crypto";

import { StoreError } from "@poppet/store";
import type { Store } from "@poppet/store";
import { Effect } from "effect";
import type { SqlClient } from "effect/sql";

import { summary } from "#src/chat-views";
import type { ApprovalEntry, ChatViews } from "#src/chat-views";
import type { ActiveReply, ChatApproval, ChatSession, Receipt, StreamEvent } from "#src/protocol";

// What a changes-mode client has seen. Messages only grow, so the newest one sent stands for all
// of them. Everything that can change in place is kept as a hash.
interface StreamState {
  readonly lastMessageId: number;
  readonly cards: ReadonlyMap<string, string>;
  readonly receipts: ReadonlyMap<string, string>;
  readonly active: string;
  readonly session: string;
}

const streamStateLimit = 1024;
const streamMessageLimit = 200;

const digest = (value: ChatSession | ChatApproval | Receipt | ActiveReply) =>
  createHash("sha256").update(JSON.stringify(value)).digest("base64url");

const cardDigests = (cards: ReadonlyMap<string, ApprovalEntry>) =>
  new Map([...cards.values()].map(({ card }) => [card.id, digest(card)]));

/** Works out what to send each client that follows a conversation as typed changes. */
export const chatStream = (
  sql: SqlClient.SqlClient,
  store: Store["Service"],
  { requireSession, approvalCards, visibleMessages, sessionReceipts, activeReply, page }: ChatViews,
) => {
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
  return (id: string, eventId: string | null) =>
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
};
