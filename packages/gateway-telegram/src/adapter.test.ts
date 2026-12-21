import { describe, expect, test } from "bun:test";

import { GatewayAdapter } from "@poppet/gateway";
import type { IncomingMessage } from "@poppet/gateway";
import { Effect, Option, Redacted, Schema, Stream } from "effect";

import { telegramAdapterLayer } from "#src/adapter";

const bodyOf = async (init: RequestInit) =>
  Schema.decodeUnknownSync(Schema.Json)(await new Response(init.body).json());

const token = "123456:telegram-secret";

const settings = {
  ownerId: "200",
  chatId: "-100500",
  homeConversationId: "-100500",
  token: Redacted.make(token),
};

const owner = { id: 200, is_bot: false, username: "owner" };
const forum = { id: -100_500, type: "supergroup", is_forum: true };

type Reply = { result: Schema.Json } | { error: number; retryAfter?: number } | "network";

const rejection = (reply: { error: number; retryAfter?: number }) =>
  Response.json(
    {
      ok: false,
      error_code: reply.error,
      description: "Rejected",
      parameters: { retry_after: reply.retryAfter ?? 0 },
    },
    { status: reply.error },
  );

/** A Bot API stand-in that records calls and serves one batch of updates. */
const fakeApi = (
  updates: ReadonlyArray<Schema.Json>,
  replies: ReadonlyMap<string, Reply> = new Map(),
) => {
  const calls: Array<{ method: string; body: Schema.Json }> = [];
  let pending = [...updates];

  const fetcher = async (input: string, init: RequestInit) => {
    if (String(input).includes("/file/bot")) {
      return new Response(new Uint8Array([1, 2, 3]));
    }

    const method = new URL(input).pathname.split("/").at(-1)!;

    const body = Schema.decodeUnknownSync(
      Schema.Struct({ name: Schema.optionalKey(Schema.String) }),
    )(await bodyOf(init));

    if (method === "getUpdates") {
      const batch = pending;
      pending = [];

      if (batch.length === 0) {
        // oxlint-disable-next-line poppet/no-fixed-test-wait -- Model an empty Telegram long poll.
        await Bun.sleep(20);
      }

      return Response.json({ ok: true, result: batch });
    }

    calls.push({ method, body: await bodyOf(init) });
    const reply = replies.get(method);

    if (reply === "network") {
      throw new TypeError(`fetch failed for ${input}`);
    }

    if (reply !== undefined && "error" in reply) {
      return rejection(reply);
    }

    const defaults = new Map<string, Schema.Json>([
      ["getMe", { id: 100, is_bot: true, username: "PoppetBot" }],
      ["getChat", forum],
      ["getChatMember", { status: "administrator", can_send_messages: true }],
      ["createForumTopic", { message_thread_id: 7, name: body.name ?? "" }],
      ["sendRichMessage", { message_id: 900, date: 1 }],
      ["getFile", { file_id: "photo-large", file_path: "photos/file_1.jpg", file_size: 3 }],
    ]);

    return Response.json({ ok: true, result: reply?.result ?? defaults.get(method) ?? true });
  };

  return { calls, fetcher };
};

const run = <A, E>(
  api: ReturnType<typeof fakeApi>,
  use: (channel: GatewayAdapter["Service"]) => Effect.Effect<A, E>,
) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const channel = yield* GatewayAdapter;
      yield* channel.accountId;

      return yield* use(channel);
    }).pipe(Effect.provide(telegramAdapterLayer(settings, api.fetcher))),
  );

const ownerMessage = (id: number, fields: { [key: string]: Schema.Json }) => ({
  update_id: id,
  message: { message_id: id, date: 1, chat: forum, from: owner, ...fields },
});

const source: IncomingMessage = {
  messageId: "10",
  scopeId: "-100500",
  parentId: "-100500",
  conversationId: null,
  senderId: "200",
  text: "Hello",
  mentioned: true,
};

describe("telegramAdapterLayer", () => {
  test("when text arrives in a forum topic, accepts only the configured owner and chat and maps the topic", async () => {
    const api = fakeApi([
      ownerMessage(1, {
        text: "@PoppetBot summarise this",
        reply_to_message: {
          message_id: 91,
          chat: forum,
          from: { id: 100, is_bot: true },
          text: "Reminder",
        },
        entities: [{ type: "mention", offset: 0, length: 10 }],
      }),
      { update_id: 2, message: { unexpected: true } },
      ownerMessage(3, {
        text: "/status@poppetbot",
        message_thread_id: 7,
        is_topic_message: true,
        entities: [{ type: "bot_command", offset: 0, length: 17 }],
      }),
      ownerMessage(4, { text: "from someone else", from: { id: 201, is_bot: false } }),
      ownerMessage(5, { text: "from another chat", chat: { id: -100_600, type: "supergroup" } }),
      ownerMessage(6, { text: "from a bot", from: { id: 300, is_bot: true } }),
      ownerMessage(7, {
        text: "unmentioned in a topic",
        message_thread_id: 8,
        is_topic_message: true,
        reply_to_message: {
          message_id: 8,
          chat: forum,
          from: { id: 100, is_bot: true },
          forum_topic_created: { name: "Topic" },
        },
      }),
    ]);

    const received = await run(api, (channel) =>
      channel.messages.pipe(Stream.take(3), Stream.runCollect),
    );

    expect(received).toEqual([
      { ...source, messageId: "1", replyTo: "91", text: "summarise this" },
      { ...source, messageId: "3", conversationId: "-100500:7", text: "/status" },
      {
        ...source,
        messageId: "7",
        conversationId: "-100500:8",
        text: "unmentioned in a topic",
        mentioned: false,
      },
    ]);
  });

  test("when a photo has a caption and multiple sizes, accepts the caption and downloads the largest size", async () => {
    const api = fakeApi([
      ownerMessage(1, {
        caption: "What is this?",
        chat: { id: -100_500, type: "supergroup" },
        photo: [
          { file_id: "photo-small", width: 90, height: 90, file_size: 1 },
          { file_id: "photo-large", width: 800, height: 800, file_size: 3 },
        ],
      }),
    ]);

    const result = await run(api, (channel) =>
      Effect.gen(function* () {
        const message = Option.getOrThrow(yield* Stream.runHead(channel.messages));
        const attachment = message.attachments![0]!;

        return { message, bytes: [...(yield* channel.download!(attachment, 1024))] };
      }),
    );

    expect(result).toEqual({
      message: {
        ...source,
        messageId: "1",
        conversationId: "-100500",
        text: "What is this?",
        mentioned: false,
        attachments: [{ id: "photo-large", name: "photo.jpg", ref: "photo-large", size: 3 }],
      },
      bytes: [1, 2, 3],
    });
  });

  test("when a topic is created, names it and permits renaming until an external edit", async () => {
    const api = fakeApi([]);

    const result = await run(api, (channel) =>
      Effect.gen(function* () {
        const created = yield* channel.naming.conversation(source, "  Trip planning  ");
        const current = yield* channel.naming.current(source, created.id);

        const stale = yield* channel.naming.rename(
          source,
          created.id,
          "Someone else's name",
          "Ignored",
        );

        const renamed = yield* channel.naming.rename(source, created.id, current, "Lisbon trip");

        return { created, current, stale, renamed };
      }),
    );

    expect(result).toEqual({
      created: { id: "-100500:7", managedName: "Trip planning" },
      current: "Trip planning",
      stale: null,
      renamed: "Lisbon trip",
    });

    expect(api.calls.filter((call) => call.method.endsWith("ForumTopic"))).toEqual([
      { method: "createForumTopic", body: { chat_id: -100_500, name: "Trip planning" } },
      {
        method: "editForumTopic",
        body: { chat_id: -100_500, message_thread_id: 7, name: "Lisbon trip" },
      },
    ]);
  });

  test.each(["-100500", "-100500:7"])(
    "when conversation %s exists, reuses it without creating it or claiming its name",
    async (conversationId) => {
      const api = fakeApi([]);

      const result = await run(api, (channel) =>
        channel.naming.conversation({ ...source, conversationId }, "New title"),
      );

      expect(result).toEqual({ id: conversationId, managedName: null });
      expect(api.calls.some((call) => call.method === "createForumTopic")).toBe(false);
    },
  );

  test("when a topic is renamed externally, reports the new name", async () => {
    const api = fakeApi([
      {
        update_id: 1,
        message: {
          message_id: 1,
          chat: forum,
          from: owner,
          message_thread_id: 7,
          forum_topic_edited: { name: "Renamed by owner" },
        },
      },
    ]);

    const result = await run(api, (channel) =>
      Effect.gen(function* () {
        const changed = yield* channel.naming.changes.pipe(Stream.runHead);

        return { changed, name: yield* channel.naming.current(source, "-100500:7") };
      }),
    );

    expect(Option.getOrNull(result.changed)).toBe("-100500:7");
    expect(result.name).toBe("Renamed by owner");
  });

  test("when a topic is addressed, sends only within the configured chat", async () => {
    const api = fakeApi([]);

    const result = await run(api, (channel) =>
      Effect.gen(function* () {
        const sent = yield* channel.send("-100500:7", "Reply", "nonce");
        const parent = yield* channel.destination("-100500:7");
        const outside = yield* channel.destination("-100600").pipe(Effect.flip);

        return { sent, parent, outside: outside.reason };
      }),
    );

    expect(result).toEqual({ sent: "900", parent: "-100500", outside: "permission" });

    expect(api.calls.find((call) => call.method === "sendRichMessage")?.body).toEqual({
      chat_id: -100_500,
      message_thread_id: 7,
      rich_message: { markdown: "Reply", skip_entity_detection: true },
    });
  });

  test.each([
    ["a rate limit", { error: 429, retryAfter: 3 }, "unavailable", 3000],
    ["a rejected request", { error: 403 }, "permission", 0],
    ["a server error", { error: 502 }, "uncertain", 0],
    ["a network failure", "network", "uncertain", 0],
  ] as const)(
    "when sending fails with %s, classifies the failure without exposing the token",
    async (_, reply, reason, retryAfterMs) => {
      const api = fakeApi([], new Map([["sendRichMessage", reply]]));

      const error = await run(api, (channel) =>
        channel.send("-100500", "Reply", "nonce").pipe(Effect.flip),
      );

      expect({ reason: error.reason, retryAfterMs: error.retryAfterMs }).toEqual({
        reason,
        retryAfterMs,
      });

      expect(JSON.stringify(error)).not.toContain(token);
    },
  );

  test("when the chat is not a forum, refuses topic creation", async () => {
    const api = fakeApi([], new Map([["getChat", { result: { id: -100_500, type: "group" } }]]));

    const error = await run(api, (channel) =>
      channel.checkAccess(source, "-100500:7").pipe(Effect.flip),
    );

    expect(error.reason).toBe("permission");
  });
});
