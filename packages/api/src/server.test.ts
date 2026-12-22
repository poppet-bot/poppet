import { describe, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  AgentLive,
  Bash,
  ChatSettings,
  defaultPolicy,
  ModelResolver,
  Pages,
  SkillsLive,
} from "@poppet/agent";
import {
  gatewaySchema,
  Gateway,
  GatewayLive,
  GatewayAdapter,
  GatewayRepositoryLive,
} from "@poppet/gateway";
import { LocalMemoryLive } from "@poppet/memory";
import { invalidRequest } from "@poppet/provider";
import type { ModelOperations, Output } from "@poppet/provider";
import { Store, StoreLive, migrate } from "@poppet/store";
import { taskSchema } from "@poppet/tasks";
import { Deferred, Effect, Layer, ManagedRuntime, Schema, Stream } from "effect";
import { SqlClient } from "effect/sql";

import { webCaller } from "#src/caller";
import { WebChat, WebChatLive } from "#src/chat";
import { ApiError, createClient } from "#src/client";
import type {
  ActiveReply,
  ChatMessage,
  ChatSession,
  ChatSnapshot,
  InboxApproval,
  MessagePage,
  Receipt,
  SessionList,
  SessionSummary,
  SkillSummary,
  StreamEvent,
  Upload,
} from "#src/protocol";
import { openApiDocument, webHandler, WebSettings } from "#src/server";
import { ApiTokens, ApiTokensLive, createToken, listTokens, revokeToken } from "#src/tokens";
import { loadWebAssets } from "#src/web-assets";
import type { WebAsset } from "#src/web-assets";

import { testAppConfig } from "../../../tools/testing/app-config";

const accessKey = "test-only-web-chat-key-with-at-least-32-characters";

const settings: WebSettings = {
  origin: "https://chat.example.test",
  hostname: "127.0.0.1",
  port: 8080,
  accessKeyHash: createHash("sha256").update(accessKey).digest("hex"),
};

// SAFETY: Each caller names the response type that the route under test returns.
const json = <T>(response: Response) => response.json() as Promise<T>;

const text = (size: number) => new Uint8Array(size).fill(0x61);

const failureOf = async (response: Response) => [
  response.status,
  (await json<{ code: string; message: string }>(response)).code,
];

interface StreamFrame {
  readonly event: string | null;
  readonly id: string | null;
  readonly data: StreamEvent;
}

// Reads server-sent events in the background, skipping comment frames.
const listen = (response: Response) => {
  const frames: Array<StreamFrame> = [];
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
  let ended = false;

  const pump = (async () => {
    let buffer = "";

    for (;;) {
      const { done, value } = await reader.read().catch(() => ({ done: true, value: undefined }));

      if (done) {
        ended = true;

        return;
      }

      buffer += value;
      let boundary = buffer.indexOf("\n\n");

      while (boundary !== -1) {
        const lines = buffer.slice(0, boundary).split("\n");
        buffer = buffer.slice(boundary + 2);
        boundary = buffer.indexOf("\n\n");

        const field = (name: string) =>
          lines.find((line) => line.startsWith(`${name}: `))?.slice(name.length + 2) ?? null;

        const data = field("data");

        if (data !== null) {
          frames.push({ event: field("event"), id: field("id"), data: JSON.parse(data) });
        }
      }
    }
  })();

  return {
    frames,
    ended: () => ended,
    lastId: () => frames.findLast((frame) => frame.id !== null)?.id ?? null,
    close: async () => {
      await reader.cancel();
      await pump;
    },
  };
};

interface StreamView {
  readonly session: ChatSession | null;
  readonly messages: ReadonlyArray<ChatMessage>;
  readonly receipts: ReadonlyArray<Receipt>;
  readonly active: ActiveReply;
}

// What a client following the stream would show after applying its events in order.
const applyEvents = (events: ReadonlyArray<StreamEvent>, start?: StreamView) => {
  const messages = new Map(start?.messages.map((message) => [message.id, message]));
  const receipts = new Map(start?.receipts.map((receipt) => [receipt.id, receipt]));
  let session = start?.session ?? null;
  let active = start?.active ?? null;

  for (const event of events) {
    if (event.type === "snapshot") {
      messages.clear();
      receipts.clear();
      event.page.messages.forEach((message) => messages.set(message.id, message));
      event.receipts.forEach((receipt) => receipts.set(receipt.id, receipt));
      session = event.session;
      active = event.active;
    } else if (event.type === "message") {
      messages.set(event.message.id, event.message);
    } else if (event.type === "approval") {
      const message = messages.get(event.messageId);

      if (message) {
        messages.set(message.id, {
          ...message,
          approvals: (message.approvals ?? []).some((card) => card.id === event.card.id)
            ? (message.approvals ?? []).map((card) =>
                card.id === event.card.id ? event.card : card,
              )
            : [...(message.approvals ?? []), event.card],
        });
      }
    } else if (event.type === "receipt") {
      receipts.set(event.receipt.id, event.receipt);
    } else if (event.type === "active") {
      active = event.active;
    } else {
      session = event.session;
    }
  }

  return {
    session,
    messages: [...messages.values()].toSorted((a, b) => a.id - b.id),
    receipts: [...receipts.values()].toSorted((a, b) => a.id.localeCompare(b.id)),
    active,
  } satisfies StreamView;
};

const storeLayer = (directory: string) =>
  StoreLive.pipe(Layer.provideMerge(testAppConfig(directory)));

const fixture = async (
  directory: string,
  assets: ReadonlyMap<string, WebAsset> = new Map([
    [
      "/index.html",
      {
        type: "text/html",
        body: new TextEncoder().encode("<h1>Poppet</h1>"),
        encoded: new Map(),
        immutable: false,
      },
    ],
  ]),
  approvalCommands?: Array<string>,
) => {
  const release = Deferred.makeUnsafe<void>();
  const entered = Deferred.makeUnsafe<void>();
  const requests: Array<Parameters<ModelOperations["stream"]>[0]> = [];

  const state = { calls: 0, fail: false, requests };

  let model: ModelOperations = {
    description: {
      provider: "test-provider",
      id: "test-model",
      name: "Test model",
      capabilities: {
        tools: !!approvalCommands,
        images: true,
        generationSettings: [],
        contextWindow: null,
        maxOutputTokens: null,
      },
    },
    stream: () =>
      Stream.concat(
        Stream.fromEffect(
          Effect.sync(() => {
            state.calls++;
          }).pipe(Effect.andThen(Deferred.succeed(entered, undefined))),
        ).pipe(Stream.flatMap(() => Stream.make({ type: "text-delta" as const, text: "Hello" }))),
        Stream.fromEffect(
          Deferred.await(release).pipe(
            Effect.andThen(
              Effect.suspend(() =>
                state.fail
                  ? Effect.fail(invalidRequest("test-provider", "Test failure"))
                  : Effect.succeed({
                      type: "completed" as const,
                      response: {
                        output: [{ type: "text" as const, text: "Hello world" }],
                        continuation: {
                          version: 1 as const,
                          provider: "test-provider",
                          model: "test-model",
                          data: { secret: "provider-only-continuation" },
                        },
                        finishReason: "stop" as const,
                        usage: { inputTokens: 1, outputTokens: 2 },
                      },
                    }),
              ),
            ),
          ),
        ),
      ),
  };

  if (approvalCommands) {
    model = {
      ...model,
      stream: (request) => {
        const output: Array<Output> =
          request.tools.length === 0
            ? [
                {
                  type: "text",
                  text: JSON.stringify({ decision: "needs_approval", reason: "Review requested" }),
                },
              ]
            : request.messages.at(-1)?.role === "tool"
              ? [{ type: "text", text: "Finished" }]
              : ["first", "second"].map((callId) => ({
                  type: "tool-call",
                  name: "bash",
                  namespace: "poppet_system",
                  callId,
                  arguments: JSON.stringify({ command: callId, cwd: "/tmp", timeoutSeconds: 5 }),
                }));

        return Stream.make({
          type: "completed",
          response: {
            output,
            continuation: { version: 1, provider: "test-provider", model: "test-model", data: {} },
            finishReason: output[0]?.type === "tool-call" ? "tool-calls" : "stop",
            usage: { inputTokens: 1, outputTokens: 1 },
          },
        });
      },
    };
  }

  const respond = model.stream;

  model = {
    ...model,
    stream: (request) => {
      state.requests.push(request);

      return respond(request);
    },
  };

  const store = storeLayer(directory);

  const agent = AgentLive.pipe(
    Layer.provideMerge([
      store,
      Layer.succeed(Bash, {
        run: (request) =>
          Effect.sync(() => {
            approvalCommands?.push(request.command);

            return { stdout: "ok", stderr: "", exitCode: 0, truncated: false };
          }),
      }),
      LocalMemoryLive.pipe(Layer.provide(store)),
      SkillsLive.pipe(Layer.provide(store)),
      Layer.succeed(ChatSettings, defaultPolicy),
      Layer.succeed(Pages, { fetch: () => Effect.die("Unexpected fetch") }),
      Layer.succeed(ModelResolver, { resolve: () => Effect.succeed(model) }),
    ]),
  );

  const runtime = ManagedRuntime.make(
    Layer.mergeAll(WebChatLive, ApiTokensLive).pipe(Layer.provideMerge(agent)),
  );

  const chat = await runtime.runPromise(WebChat);
  const tokens = await runtime.runPromise(ApiTokens);

  const handler = webHandler(settings, chat, tokens, assets);

  const send = (path: string, body?: Schema.Json, cookie = "", origin = settings.origin) =>
    handler(
      new Request(`${settings.origin}${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers: {
          host: new URL(settings.origin).host,
          origin,
          cookie,
          "content-type": "application/json",
        },
        ...(body !== undefined && { body: JSON.stringify(body) }),
      }),
    );

  const login = async () => {
    const response = await send("/api/v1/login", { key: accessKey });
    expect(response.status).toBe(200);

    return response.headers.get("set-cookie")!.split(";")[0]!;
  };

  const settled = (id: string) =>
    runtime.runPromise(
      Effect.gen(function* () {
        for (;;) {
          const receipt = yield* chat.receipt(id);

          if (receipt?.status !== "accepted") {
            return receipt;
          }

          yield* Effect.sleep("5 millis");
        }
      }).pipe(Effect.timeout("3 seconds")),
    );

  return { runtime, chat, tokens, state, send, handler, login, release, entered, settled };
};

describe.concurrent("web chat", () => {
  test("when clients share lists, rejects unsigned requests and stale changes without overwriting newer items", async () => {
    const directory = await mkdtemp(join(tmpdir(), "poppet-web-"));
    const app = await fixture(directory);

    try {
      expect((await app.send("/lists")).status).toBe(200);
      expect((await app.send("/api/v1/lists")).status).toBe(401);
      expect((await app.send("/api/v1/lists", {})).status).toBe(401);
      const cookie = await app.login();

      const client = createClient({
        baseUrl: settings.origin,
        fetch: (input, init) => {
          const headers = new Headers(init.headers);
          headers.set("host", new URL(settings.origin).host);
          headers.set("origin", settings.origin);
          headers.set("cookie", cookie);

          return app.handler(new Request(input, { ...init, headers }));
        },
      });

      const { revision } = await client.lists();

      const captured = await client.updateLists({
        revision,
        change: {
          action: "add",
          titles: ["Collect order"],
          list: null,
          notes: null,
          priority: null,
          due: null,
        },
      });

      expect(captured.items[0]).toMatchObject({ list: "Inbox", title: "Collect order" });
      const itemId = captured.items[0]!.id;

      const waiting = await client.updateLists({
        revision: captured.revision,
        change: { action: "wait", itemId, version: 1, waitingFor: "Sam" },
      });

      await expect(
        client.updateLists({
          revision: captured.revision,
          change: { action: "wait", itemId, version: null, waitingFor: "Lee" },
        }),
      ).rejects.toMatchObject({ status: 409, code: "lists_changed" });
      await expect(
        client.updateLists({
          revision: waiting.revision,
          change: { action: "remind", itemId, at: "yesterday", delivery: null },
        }),
      ).rejects.toMatchObject({ status: 400 });
      await expect(
        client.updateLists({
          revision: waiting.revision,
          change: { action: "remind", itemId, at: "2099-06-01", delivery: "discord:" },
        }),
      ).rejects.toMatchObject({ status: 400, message: expect.stringContaining("<gateway>") });
      expect(await client.lists()).toEqual(waiting);
    } finally {
      await app.runtime.dispose();
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("when web and Discord decide the same requests, settles both prompts and delivers one reply to Discord", async () => {
    const directory = await mkdtemp(join(tmpdir(), "poppet-web-discord-"));
    const executed: Array<string> = [];
    const app = await fixture(directory, undefined, executed);
    const prompts: Array<string> = [];
    const updates = new Map<string, string>();
    const delivered: Array<string> = [];

    const channel = Layer.succeed(GatewayAdapter, {
      id: "discord",
      accountId: Effect.succeed("bot"),
      policy: { ownerId: "owner", scopeId: "guild" },
      messages: Stream.never,
      checkAccess: () => Effect.void,
      destination: () => Effect.succeed("thread"),
      typing: () => Effect.void,
      mark: () => Effect.void,
      status: Effect.succeed({ connected: true }),
      textLimit: 2000,
      naming: {
        sanitize: (title) => title,
        conversation: () => Effect.succeed({ id: "thread", managedName: null }),
        current: () => Effect.die("Unexpected lookup"),
        rename: () => Effect.die("Unexpected rename"),
        changes: Stream.never,
      },
      send: (conversation, text) =>
        Effect.sync(() => {
          delivered.push(`${conversation}: ${text}`);

          return "reply";
        }),
      approvals: {
        actions: Stream.never,
        send: (_conversation, prompt) =>
          Effect.sync(() => {
            prompts.push(prompt.requestId);

            return prompt.requestId;
          }),
        update: (_conversation, _message, id, state) =>
          Effect.sync(() => {
            updates.set(id, state);
          }),
      },
    });

    try {
      const cookie = await app.login();
      expect((await app.send("/api/v1/approvals")).status).toBe(401);

      const inbox = () =>
        Effect.promise(async (): Promise<Array<InboxApproval>> =>
          json(await app.send("/api/v1/approvals", undefined, cookie)),
        );

      const approve = (id: string) =>
        Effect.promise(async () => {
          const response = await app.send(
            `/api/v1/approvals/${id}`,
            { decision: "approved" },
            cookie,
          );

          expect(await response.json()).toEqual({ state: "approved" });
        });

      await app.runtime.runPromise(
        Effect.gen(function* () {
          const gateway = yield* Gateway;

          const source = {
            scopeId: "guild",
            parentId: "parent",
            conversationId: "thread",
            senderId: "owner",
            text: "Run both commands",
            mentioned: true,
            messageId: "start",
          };

          yield* gateway.accept(source);
          yield* gateway.processNext;
          const [first] = yield* inbox();
          expect(first).toMatchObject({
            action: "first",
            conversation: expect.stringContaining("discord:thread"),
            expiresAt: expect.any(Number),
            card: { id: prompts[0], codeBlock: { content: "first" } },
          });
          yield* approve(first!.card.id);
          expect(yield* inbox()).toEqual([]);
          yield* gateway.sweepApprovals;
          yield* gateway.processNext;
          const [second] = yield* inbox();
          expect(second?.card.id).toBe(prompts[1]);
          yield* Effect.all(
            [
              gateway.answerApproval({
                requestId: second!.card.id,
                decision: "approve",
                source: { ...source, messageId: second!.card.id },
                reply: () => Effect.void,
              }),
              approve(second!.card.id),
            ],
            { concurrency: "unbounded" },
          );
          yield* gateway.sweepApprovals;
          yield* gateway.processNext;
          expect(yield* gateway.processNext).toBe(false);
          expect(yield* gateway.deliverNext).toBe(true);
          expect(yield* gateway.deliverNext).toBe(false);
          expect(delivered).toEqual(["thread: Finished"]);
          expect(executed).toEqual(["first", "second"]);
          expect([...updates.values()]).toEqual(["approved", "approved"]);
          expect(yield* inbox()).toEqual([]);
        }).pipe(
          Effect.provide(
            GatewayLive.pipe(Layer.provide([channel, GatewayRepositoryLive, SkillsLive])),
          ),
        ),
      );
    } finally {
      await app.runtime.dispose();
      await rm(directory, { recursive: true, force: true });
    }
  });
  test("when a parked web reply survives restart and two tabs approve it, executes once and displays the next approval", async () => {
    const directory = await mkdtemp(join(tmpdir(), "poppet-web-approval-"));
    const executed: Array<string> = [];
    let app = await fixture(directory, undefined, executed);
    const id = randomUUID();

    try {
      const receipt = await app.runtime.runPromise(
        app.chat.submit({ id, sessionId: null, text: "Run both commands" }),
      );

      const pending = () =>
        app.runtime.runPromise(
          Effect.gen(function* () {
            for (;;) {
              const snapshot = yield* app.chat.snapshot(receipt.sessionId);

              const card = snapshot.messages
                .flatMap((message) => message.approvals ?? [])
                .find((card) => card.state === "pending");

              if (card && !snapshot.active) {
                return card;
              }

              yield* Effect.sleep("10 millis");
            }
          }).pipe(Effect.timeout("3 seconds")),
        );

      const first = await pending();
      expect(first.codeBlock?.content).toBe("first");
      await app.runtime.dispose();
      app = await fixture(directory, undefined, executed);
      expect((await pending()).id).toBe(first.id);
      const cookie = await app.login();
      const endpoint = `/api/v1/approvals/${first.id}`;
      expect((await app.send(endpoint, { decision: "approved" })).status).toBe(401);

      const answers = await Promise.all([
        app.send(endpoint, { decision: "approved" }, cookie),
        app.send(endpoint, { decision: "approved" }, cookie),
      ]);

      for (const answer of answers) {
        expect(await answer.json()).toEqual({ state: "approved" });
      }

      const second = await pending();
      expect(second.codeBlock?.content).toBe("second");
      expect(executed).toEqual(["first"]);
      const stale = await app.send(endpoint, { decision: "denied" }, cookie);
      expect(await stale.json()).toEqual({ state: "approved" });
      await app.runtime.runPromise(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`UPDATE approvals SET created_at=0,expires_at=1 WHERE id=${second.id}`;
        }),
      );
      expect((await app.settled(id))?.status).toBe("failed");
      const snapshot = await app.runtime.runPromise(app.chat.snapshot(receipt.sessionId));
      expect(
        snapshot.messages
          .flatMap((message) => message.approvals ?? [])
          .map((card) => [card.state, card.actor]),
      ).toEqual([
        ["approved", "web (access-key holder)"],
        ["expired", null],
      ]);
      expect(executed).toEqual(["first"]);
    } finally {
      await app.runtime.dispose();
      await rm(directory, { recursive: true, force: true });
    }
  });
  test("when browsing mixed session history after upgrading, filters by the original source", async () => {
    const directory = await mkdtemp(join(tmpdir(), "poppet-web-origins-"));

    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          for (const [schema, version] of [
            [taskSchema, 5],
            [gatewaySchema, 2],
          ] as const) {
            yield* migrate({
              ...schema,
              version,
              loader: schema.loader.pipe(
                Effect.map((entries) => entries.filter(([id]) => id <= version)),
              ),
            });
          }

          const sql = yield* SqlClient.SqlClient;
          yield* sql`INSERT INTO sessions (id, provider, model, created_at, updated_at, title_source) VALUES
          ('direct', 'test', 'test', 1, 1, 'fallback'),
          ('renamed-task', 'test', 'test', 2, 5, 'manual'),
          ('old-thread', 'test', 'test', 3, 3, 'generated'),
          ('bound', 'test', 'test', 4, 4, 'generated')`;
          yield* sql`INSERT INTO jobs (id, name, prompt, provider, model, schedule, created_at)
          VALUES ('job', 'Summary', 'Summarise', 'test', 'test', '{}', 0)`;
          yield* sql`INSERT INTO job_occurrences
          (id, job_id, revision, definition, scheduled_at, available_at, status, session_id)
          VALUES ('occ', 'job', 0, '{}', 0, 0, 'completed', 'renamed-task')`;
          yield* sql`INSERT INTO gateway_bindings (adapter, account, scope_id, conversation_id, session_id)
          VALUES ('discord', 'account', 'scope', 'thread', 'bound')`;
          yield* sql`INSERT INTO gateway_inbox (adapter, account, external_id, payload, session_id, run_id, state, occurrence_id) VALUES
          ('slack', 'account', 'reply', '{}', 'old-thread', 'first', 'completed', NULL),
          ('slack', 'account', 'delivery', '{}', 'renamed-task', 'second', 'completed', 'occ')`;
        }).pipe(Effect.provide(storeLayer(directory))),
      );

      const app = await fixture(directory);

      try {
        const cookie = await app.login();

        const list = async (source?: string) => {
          const query = source ? `?source=${encodeURIComponent(source)}` : "";
          const response = await app.send(`/api/v1/session-list${query}`, undefined, cookie);
          expect(response.status).toBe(200);
          const { sessions, gateways } = await json<SessionList>(response);
          expect(gateways).toEqual(["discord", "slack"]);

          return sessions.map(({ id }) => id);
        };

        await app.runtime.runPromise(
          Store.use((store) =>
            store.createSession("test", "test", {
              id: "new-task",
              origin: "scheduled",
              taskTitle: "Today's summary",
            }),
          ),
        );
        expect(await list()).toEqual(["direct"]);
        expect(await list("scheduled")).toEqual(["new-task", "renamed-task"]);
        expect(await list("gateway:slack")).toEqual(["old-thread"]);
        expect(await list("gateway:discord")).toEqual(["bound"]);
        expect(await list("all")).toEqual([
          "new-task",
          "renamed-task",
          "bound",
          "old-thread",
          "direct",
        ]);
        expect((await app.send("/api/v1/sessions/renamed-task", undefined, cookie)).status).toBe(
          200,
        );
      } finally {
        await app.runtime.dispose();
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  test.each([false, true])(
    "when proxy trust is %j, enforces the applicable login throttle",
    async (trustProxy) => {
      const directory = await mkdtemp(join(tmpdir(), "poppet-web-throttle-"));
      const app = await fixture(directory);

      const handler = webHandler({ ...settings, trustProxy }, app.chat, app.tokens, new Map(), {
        clientAttempts: 2,
        totalAttempts: 4,
      });

      try {
        const limit = trustProxy ? 4 : 2;

        for (let index = 0; index <= limit; index++) {
          const request = new Request(settings.origin + "/api/v1/login", {
            method: "POST",
            headers: {
              host: new URL(settings.origin).host,
              origin: settings.origin,
              "content-type": "application/json",
              "x-forwarded-for": `192.0.2.${index + 1}`,
            },
            body: JSON.stringify({ key: "wrong".repeat(10) }),
          });

          const response = await handler(request, "127.0.0.1");
          expect(response.status).toBe(index < limit ? 401 : 429);
        }
      } finally {
        await app.runtime.dispose();
        await rm(directory, { recursive: true, force: true });
      }
    },
  );

  test("when all event stream slots are in use, refuses another until a stream closes", async () => {
    const directory = await mkdtemp(join(tmpdir(), "poppet-web-stream-cap-"));
    const app = await fixture(directory);
    const streams: Array<Response> = [];

    try {
      const cookie = await app.login();

      const submitted = await app.send(
        "/api/v1/submissions",
        { id: randomUUID(), sessionId: null, text: "Hello" },
        cookie,
      );

      const { sessionId } = Schema.decodeUnknownSync(Schema.Struct({ sessionId: Schema.String }))(
        await submitted.json(),
      );

      const open = () => app.send(`/api/v1/sessions/${sessionId}/events`, undefined, cookie);

      streams.push(...(await Promise.all(Array.from({ length: 32 }, open))));
      expect(streams.every((response) => response.status === 200)).toBe(true);
      expect((await open()).status).toBe(429);
      await streams.pop()?.body?.cancel();
      const reopened = await open();
      streams.push(reopened);
      expect(reopened.status).toBe(200);
    } finally {
      await Promise.all(streams.map((response) => response.body?.cancel()));
      await app.runtime.dispose();
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("when a browser accepts a compressed asset, serves that copy and caches only hashed files", async () => {
    const directory = await mkdtemp(join(tmpdir(), "poppet-web-encoding-"));
    const dist = await mkdtemp(join(tmpdir(), "poppet-web-dist-"));

    await Promise.all(
      Object.entries({
        "index.html": "<h1>Poppet</h1>",
        "index.html.br": "page-br",
        "index-abcd1234.js": "console.log('poppet');",
        "index-abcd1234.js.br": "script-br",
        "index-abcd1234.js.gz": "script-gz",
      }).map(([name, text]) => writeFile(join(dist, name), text)),
    );

    const app = await fixture(directory, await loadWebAssets(dist));

    const get = async (path: string, acceptEncoding?: string) => {
      const response = await app.handler(
        new Request(`${settings.origin}${path}`, {
          headers: {
            host: new URL(settings.origin).host,
            ...(acceptEncoding !== undefined && { "accept-encoding": acceptEncoding }),
          },
        }),
      );

      return {
        status: response.status,
        body: await response.text(),
        encoding: response.headers.get("content-encoding"),
        cache: response.headers.get("cache-control"),
        vary: response.headers.get("vary"),
      };
    };

    try {
      expect(await get("/index-abcd1234.js", "gzip, deflate, br, zstd")).toEqual({
        status: 200,
        body: "script-br",
        encoding: "br",
        cache: "public, max-age=31536000, immutable",
        vary: "accept-encoding",
      });
      expect(await get("/index-abcd1234.js", "br;q=0, gzip")).toMatchObject({
        body: "script-gz",
        encoding: "gzip",
      });
      expect(await get("/index-abcd1234.js")).toMatchObject({
        body: "console.log('poppet');",
        encoding: null,
      });
      expect(await get("/chat/example", "gzip")).toMatchObject({
        body: "<h1>Poppet</h1>",
        encoding: null,
        cache: "no-store",
      });
      expect(await get("/chat/example", "br")).toMatchObject({
        body: "page-br",
        encoding: "br",
        cache: "no-store",
      });
      expect((await get("/index-abcd1234.js.br")).status).toBe(404);
      expect((await get("/api/v1/sessions")).cache).toBe("no-store");
    } finally {
      await app.runtime.dispose();
      await rm(directory, { recursive: true, force: true });
      await rm(dist, { recursive: true, force: true });
    }
  });

  test("when the browser calls protected routes, validates access, origins and bodies and honors revocation", async () => {
    const directory = await mkdtemp(join(tmpdir(), "poppet-web-"));
    const app = await fixture(directory);

    try {
      expect((await app.send("/api/v1/sessions")).status).toBe(401);
      expect(
        (await app.send("/api/v1/login", { key: accessKey }, "", "https://evil.example")).status,
      ).toBe(403);
      expect((await app.send("/api/v1/login", { key: "wrong".repeat(10) })).status).toBe(401);
      const login = await app.send("/api/v1/login", { key: accessKey });
      expect(login.headers.get("set-cookie")).toContain(
        "HttpOnly; SameSite=Strict; Path=/; Max-Age=43200; Secure",
      );
      const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
      expect((await app.send("/api/v1/sessions", undefined, cookie)).status).toBe(200);
      expect(
        (
          await app.send(
            "/api/v1/submissions",
            { id: randomUUID(), sessionId: null, text: " " },
            cookie,
          )
        ).status,
      ).toBe(400);
      expect(
        (
          await app.send(
            "/api/v1/submissions",
            { id: randomUUID(), sessionId: null, text: "hi", command: "shell" },
            cookie,
          )
        ).status,
      ).toBe(400);
      expect(
        (
          await app.send(
            "/api/v1/submissions",
            { id: randomUUID(), sessionId: null, text: "x".repeat(300_000) },
            cookie,
          )
        ).status,
      ).toBe(413);
      expect((await app.send("/v1/commands", { kind: "store" }, cookie)).status).toBe(404);
      const page = await app.send("/chat/example");
      expect(page.status).toBe(200);
      expect(page.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
      await app.send("/api/v1/logout", {}, cookie);
      expect((await app.send("/api/v1/sessions", undefined, cookie)).status).toBe(401);
      expect(app.state.calls).toBe(0);
    } finally {
      await app.runtime.dispose();
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("when a request fails, answers with a stable code and serves the OpenAPI document without sign-in", async () => {
    const directory = await mkdtemp(join(tmpdir(), "poppet-web-"));
    const app = await fixture(directory);

    try {
      const document = await app.send("/api/v1/openapi.json");
      expect(document.status).toBe(200);
      expect(await document.json()).toEqual(openApiDocument);

      expect(await failureOf(await app.send("/api/v1/sessions"))).toEqual([401, "unauthorized"]);
      expect(await failureOf(await app.send("/api/v1/login", { key: "wrong".repeat(10) }))).toEqual(
        [401, "incorrect_access_key"],
      );
      expect(
        await failureOf(await app.send("/api/v1/logout", {}, "", "https://evil.example")),
      ).toEqual([403, "forbidden"]);

      const cookie = await app.login();
      expect(
        await failureOf(await app.send("/api/v1/submissions", { id: "short" }, cookie)),
      ).toEqual([400, "invalid_request"]);
      expect(await failureOf(await app.send("/api/v1/missing", undefined, cookie))).toEqual([
        404,
        "not_found",
      ]);
      expect(
        await failureOf(await app.send("/api/v1/sessions/missing", undefined, cookie)),
      ).toEqual([404, "not_found"]);

      const submission = { id: randomUUID(), sessionId: null, text: "Hello" };
      expect((await app.send("/api/v1/submissions", submission, cookie)).status).toBe(202);
      expect(
        await failureOf(
          await app.send("/api/v1/submissions", { ...submission, text: "Other" }, cookie),
        ),
      ).toEqual([409, "submission_conflict"]);
      await app.runtime.runPromise(Deferred.succeed(app.release, undefined));
      await app.settled(submission.id);
    } finally {
      await app.runtime.dispose();
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("when a client sends an API token, needs no Origin, attributes its approvals, and loses access once the token is revoked", async () => {
    const directory = await mkdtemp(join(tmpdir(), "poppet-web-token-"));
    const executed: Array<string> = [];
    const app = await fixture(directory, undefined, executed);

    try {
      const { token } = await app.runtime.runPromise(createToken("phone"));

      const bearer = (path: string, body?: Schema.Json, credential = token) =>
        app.handler(
          new Request(`${settings.origin}${path}`, {
            method: body === undefined ? "GET" : "POST",
            headers: {
              host: new URL(settings.origin).host,
              authorization: `Bearer ${credential}`,
              "content-type": "application/json",
            },
            ...(body !== undefined && { body: JSON.stringify(body) }),
          }),
        );

      const submitted = await bearer("/api/v1/submissions", {
        id: randomUUID(),
        sessionId: null,
        text: "Run both commands",
      });

      expect(submitted.status).toBe(202);
      const { sessionId } = await json<Receipt>(submitted);

      const events = await bearer(`/api/v1/sessions/${sessionId}/events`);
      expect(events.status).toBe(200);
      const reader = events.body!.getReader();
      expect((await reader.read()).done).toBe(false);

      const pending = async () => {
        for (;;) {
          const snapshot = await json<ChatSnapshot>(await bearer(`/api/v1/sessions/${sessionId}`));
          const card = snapshot.messages.flatMap((message) => message.approvals ?? [])[0];

          if (card) {
            return card;
          }

          await Bun.sleep(10);
        }
      };

      const card = await pending();
      expect(
        await json(await bearer(`/api/v1/approvals/${card.id}`, { decision: "approved" })),
      ).toEqual({ state: "approved" });
      expect((await pending()).actor).toBe("api (phone)");

      const [saved] = await app.runtime.runPromise(listTokens);
      expect(saved).toMatchObject({ name: "phone" });
      expect(saved).not.toHaveProperty("token");
      expect(saved?.lastUsedAt).not.toBeNull();

      await app.runtime.runPromise(revokeToken("phone"));
      expect(await failureOf(await bearer("/api/v1/sessions"))).toEqual([401, "unauthorized"]);

      for (;;) {
        if ((await reader.read()).done) {
          break;
        }
      }
    } finally {
      await app.runtime.dispose();
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("when API tokens keep failing from one client, refuses that client even with a valid token", async () => {
    const directory = await mkdtemp(join(tmpdir(), "poppet-web-token-"));
    const app = await fixture(directory);

    try {
      const { token } = await app.runtime.runPromise(createToken("script"));

      const bearer = (credential: string) =>
        app.handler(
          new Request(`${settings.origin}/api/v1/sessions`, {
            headers: {
              host: new URL(settings.origin).host,
              authorization: `Bearer ${credential}`,
            },
          }),
          "203.0.113.7",
        );

      expect((await bearer(token)).status).toBe(200);

      for (let attempt = 0; attempt < 10; attempt++) {
        expect((await bearer(`poppet_guess${attempt}`)).status).toBe(401);
      }

      expect(await failureOf(await bearer(token))).toEqual([429, "rate_limited"]);
    } finally {
      await app.runtime.dispose();
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("when paging a long conversation while new messages arrive, returns every visible message once, newest first", async () => {
    const directory = await mkdtemp(join(tmpdir(), "poppet-web-pages-"));
    const app = await fixture(directory);

    try {
      const sessionId = await app.runtime.runPromise(
        Effect.gen(function* () {
          const store = yield* Store;
          const sql = yield* SqlClient.SqlClient;
          const session = yield* store.createSession("test-provider", "test-model");

          // Each exchange saves a user message, a tool-only step, a tool result, and a reply.
          const exchange = (turn: number) =>
            Effect.forEach(
              [
                { role: "user", text: `question ${turn}` },
                {
                  role: "assistant",
                  output: [
                    {
                      type: "tool-call",
                      name: "bash",
                      namespace: "poppet_system",
                      callId: `c${turn}`,
                      arguments: "{}",
                    },
                  ],
                  continuation: null,
                },
                { role: "tool", callId: `c${turn}`, output: "ok" },
                {
                  role: "assistant",
                  output: [{ type: "text", text: `answer ${turn}` }],
                  continuation: null,
                },
              ],
              (message) =>
                sql`INSERT INTO messages (session_id, run_id, position, created_at, payload)
                  SELECT ${session.id}, NULL, COALESCE(MAX(position), -1) + 1, 0,
                    ${JSON.stringify(message)}
                  FROM messages WHERE session_id = ${session.id}`,
              { discard: true },
            );

          yield* Effect.forEach(
            Array.from({ length: 30 }, (_, turn) => turn),
            exchange,
            {
              discard: true,
            },
          );

          return { id: session.id, exchange };
        }),
      );

      const cookie = await app.login();
      const expected = (await app.runtime.runPromise(app.chat.snapshot(sessionId.id))).messages;
      expect(expected).toHaveLength(60);

      const page = async (before: number | null, limit: number) =>
        json<MessagePage>(
          await app.send(
            `/api/v1/sessions/${sessionId.id}/messages?limit=${limit}${before === null ? "" : `&before=${before}`}`,
            undefined,
            cookie,
          ),
        );

      const seen: Array<ChatMessage> = [];
      let before: number | null = null;

      for (let request = 0; request < 100; request++) {
        const result: MessagePage = await page(before, 7);
        seen.push(...result.messages);

        if (request === 0) {
          await app.runtime.runPromise(sessionId.exchange(30));
        }

        before = result.nextBefore;

        if (before === null) {
          break;
        }
      }

      expect(seen).toEqual(expected.toReversed());
      expect((await page(null, 2)).messages.map((message) => message.text)).toEqual([
        "answer 30",
        "question 30",
      ]);
      expect(
        await failureOf(
          await app.send(`/api/v1/sessions/${sessionId.id}/messages?limit=201`, undefined, cookie),
        ),
      ).toEqual([400, "invalid_request"]);
      expect(
        await failureOf(
          await app.send(
            `/api/v1/sessions/${sessionId.id}/messages?before=999999`,
            undefined,
            cookie,
          ),
        ),
      ).toEqual([404, "not_found"]);
    } finally {
      await app.runtime.dispose();
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("when a reply is parked for approval, summarizes the session with its pending card and latest reply", async () => {
    const directory = await mkdtemp(join(tmpdir(), "poppet-web-summary-"));
    const executed: Array<string> = [];
    const app = await fixture(directory, undefined, executed);

    try {
      const cookie = await app.login();
      const id = randomUUID();

      const receipt = await app.runtime.runPromise(
        app.chat.submit({ id, sessionId: null, text: "Run both commands" }),
      );

      const summarize = async () =>
        json<SessionSummary>(
          await app.send(`/api/v1/sessions/${receipt.sessionId}/summary`, undefined, cookie),
        );

      // Waits for a pending approval other than the one already decided.
      const pendingAfter = (decided: string) =>
        app.runtime.runPromise(
          Effect.gen(function* () {
            for (;;) {
              const card = (yield* Effect.promise(summarize)).pendingApproval;

              if (card && card.id !== decided) {
                return card;
              }

              yield* Effect.sleep("10 millis");
            }
          }).pipe(Effect.timeout("3 seconds")),
        );

      const parked = await app.runtime.runPromise(
        Effect.gen(function* () {
          for (;;) {
            const summary = yield* Effect.promise(summarize);

            if (summary.pendingApproval) {
              return summary;
            }

            yield* Effect.sleep("10 millis");
          }
        }).pipe(Effect.timeout("3 seconds")),
      );

      expect(parked).toMatchObject({
        session: { id: receipt.sessionId },
        reply: "waiting",
        pendingApproval: { state: "pending", codeBlock: { content: "first" } },
        latestReply: null,
        latestReceipt: { id, status: "accepted" },
      });

      const first = parked.pendingApproval!;
      await app.send(`/api/v1/approvals/${first.id}`, { decision: "approved" }, cookie);
      const second = await pendingAfter(first.id);
      await app.send(`/api/v1/approvals/${second.id}`, { decision: "approved" }, cookie);

      expect((await app.settled(id))?.status).toBe("completed");
      expect(await summarize()).toMatchObject({
        reply: "idle",
        pendingApproval: null,
        latestReply: { text: "Finished", truncated: false },
        latestReceipt: { id, status: "completed" },
      });
    } finally {
      await app.runtime.dispose();
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("when following changes through approvals and a resumed connection, matches a fresh snapshot at every step", async () => {
    const directory = await mkdtemp(join(tmpdir(), "poppet-web-changes-"));
    const executed: Array<string> = [];
    const app = await fixture(directory, undefined, executed);

    try {
      const cookie = await app.login();
      const id = randomUUID();

      const receipt = await app.runtime.runPromise(
        app.chat.submit({ id, sessionId: null, text: "Run both commands" }),
      );

      const open = (lastEventId?: string) =>
        app.handler(
          new Request(
            `${settings.origin}/api/v1/sessions/${receipt.sessionId}/events?mode=changes`,
            {
              headers: {
                host: new URL(settings.origin).host,
                cookie,
                ...(lastEventId !== undefined && { "last-event-id": lastEventId }),
              },
            },
          ),
        );

      const fresh = async () =>
        applyEvents(
          (await app.runtime.runPromise(app.chat.advanceStream(receipt.sessionId, null))).events,
        );

      // Waits until the followed view equals a fresh snapshot, and returns it.
      const converge = (view: () => StreamView) =>
        app.runtime.runPromise(
          Effect.gen(function* () {
            for (;;) {
              const expected = yield* Effect.promise(fresh);

              if (JSON.stringify(view()) === JSON.stringify(expected)) {
                return expected;
              }

              yield* Effect.sleep("50 millis");
            }
          }).pipe(Effect.timeout("4 seconds")),
        );

      const first = listen(await open());
      const view = () => applyEvents(first.frames.map((frame) => frame.data));

      const pendingCard = (state: StreamView) =>
        state.messages
          .flatMap((message) => message.approvals ?? [])
          .find((card) => card.state === "pending");

      let state = await converge(view);

      while (!pendingCard(state)) {
        state = await converge(view);
      }

      expect(first.frames[0]?.data.type).toBe("snapshot");
      const card = pendingCard(state)!;
      await app.send(`/api/v1/approvals/${card.id}`, { decision: "approved" }, cookie);
      state = await converge(view);

      while (pendingCard(state)?.id === card.id || !pendingCard(state)) {
        state = await converge(view);
      }

      expect(first.frames.some((frame) => frame.data.type === "approval")).toBe(true);
      expect(first.frames.slice(1).every((frame) => frame.data.type !== "snapshot")).toBe(true);
      const resumeFrom = first.lastId()!;
      const seen = view();
      await first.close();

      const second = pendingCard(state)!;
      await app.send(`/api/v1/approvals/${second.id}`, { decision: "approved" }, cookie);
      expect((await app.settled(id))?.status).toBe("completed");

      const resumed = listen(await open(resumeFrom));

      const resumedView = () =>
        applyEvents(
          resumed.frames.map((frame) => frame.data),
          seen,
        );

      state = await converge(resumedView);
      expect(resumed.frames.map((frame) => frame.data.type)).not.toContain("snapshot");
      expect(state.messages.at(-1)?.text).toBe("Finished");
      expect(state.receipts).toEqual([
        { id, sessionId: receipt.sessionId, status: "completed", error: null },
      ]);
      await resumed.close();

      const unknown = listen(await open("unknown-event-id"));
      await converge(() => applyEvents(unknown.frames.map((frame) => frame.data)));
      expect(unknown.frames[0]?.data.type).toBe("snapshot");
      await unknown.close();
    } finally {
      await app.runtime.dispose();
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("when following changes through a live reply, a stop, and a delete, matches a fresh snapshot and then ends", async () => {
    const directory = await mkdtemp(join(tmpdir(), "poppet-web-changes-"));
    const app = await fixture(directory);

    try {
      const cookie = await app.login();
      const id = randomUUID();

      const receipt = await app.runtime.runPromise(
        app.chat.submit({ id, sessionId: null, text: "Hello" }),
      );

      await app.runtime.runPromise(Deferred.await(app.entered));

      const stream = listen(
        await app.send(
          `/api/v1/sessions/${receipt.sessionId}/events?mode=changes`,
          undefined,
          cookie,
        ),
      );

      const view = () => applyEvents(stream.frames.map((frame) => frame.data));

      const converge = () =>
        app.runtime.runPromise(
          Effect.gen(function* () {
            for (;;) {
              const expected = applyEvents(
                (yield* app.chat.advanceStream(receipt.sessionId, null)).events,
              );

              if (JSON.stringify(view()) === JSON.stringify(expected)) {
                return expected;
              }

              yield* Effect.sleep("50 millis");
            }
          }).pipe(Effect.timeout("4 seconds")),
        );

      expect((await converge()).active?.text).toBe("Hello");
      await app.send(`/api/v1/sessions/${receipt.sessionId}/stop`, {}, cookie);
      expect((await app.settled(id))?.status).toBe("interrupted");
      const stopped = await converge();
      expect(stopped.active).toBeNull();
      expect(stopped.receipts.map((saved) => saved.status)).toEqual(["interrupted"]);

      expect(
        (
          await app.handler(
            new Request(`${settings.origin}/api/v1/sessions/${receipt.sessionId}`, {
              method: "DELETE",
              headers: { host: new URL(settings.origin).host, origin: settings.origin, cookie },
            }),
          )
        ).status,
      ).toBe(200);

      await app.runtime.runPromise(
        Effect.gen(function* () {
          while (!stream.ended()) {
            yield* Effect.sleep("50 millis");
          }
        }).pipe(Effect.timeout("3 seconds")),
      );
    } finally {
      await app.runtime.dispose();
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("when skills are listed, returns those a message can name and leaves out invalid ones", async () => {
    const directory = await mkdtemp(join(tmpdir(), "poppet-web-skills-"));

    const write = async (name: string, content: string | Uint8Array) => {
      await mkdir(join(directory, "skills", name), { recursive: true });
      await writeFile(join(directory, "skills", name, "SKILL.md"), content);
    };

    await write("deploy", "<!-- manual-only -->\n# Deploy\n\nShip the site.\n\nThen check it.");
    await write("broken", new Uint8Array([0xff]));
    const app = await fixture(directory);

    try {
      expect(await failureOf(await app.send("/api/v1/skills"))).toEqual([401, "unauthorized"]);

      const response = await app.send("/api/v1/skills", undefined, await app.login());
      const skills = await json<ReadonlyArray<SkillSummary>>(response);
      expect(skills.map(({ name }) => name)).toEqual(["daily-briefing", "deploy", "weekly-review"]);
      expect(skills[1]).toEqual({ name: "deploy", description: "Deploy: Ship the site." });
    } finally {
      await app.runtime.dispose();
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("when a message carries uploaded files, the model receives them and a retry returns the saved receipt", async () => {
    const directory = await mkdtemp(join(tmpdir(), "poppet-web-uploads-"));
    const app = await fixture(directory);

    try {
      const cookie = await app.login();
      const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
      const notes = new TextEncoder().encode("Total: 12.40");

      const upload = async (name: string, body: Uint8Array) => {
        const response = await app.handler(
          new Request(`${settings.origin}/api/v1/uploads?name=${name}`, {
            method: "POST",
            headers: {
              host: new URL(settings.origin).host,
              origin: settings.origin,
              cookie,
              "content-type": "application/octet-stream",
            },
            body,
          }),
        );

        expect(response.status).toBe(201);

        return json<Upload>(response);
      };

      const image = await upload("receipt.png", png);
      const text = await upload("notes.txt", notes);
      expect(image).toMatchObject({ name: "receipt.png", mediaType: "image/png", size: 11 });

      const submission = {
        id: randomUUID(),
        sessionId: null,
        text: "What is the total?",
        attachments: [image.id, text.id],
      };

      const sent = await app.send("/api/v1/submissions", submission, cookie);
      expect(sent.status).toBe(202);
      const receipt = await json<Receipt>(sent);
      await app.runtime.runPromise(Deferred.await(app.entered));

      const request = app.state.requests[0]!;

      const files = [
        { name: "receipt.png", mediaType: "image/png", size: 11 },
        { name: "notes.txt", mediaType: "text/plain", size: notes.length },
      ];

      expect(request.messages.at(-1)).toMatchObject({ role: "user", attachments: files });
      expect(request.attachments?.map(({ id: _, ...content }) => content)).toEqual([
        { base64: Buffer.from(png).toString("base64") },
        { text: "Total: 12.40" },
      ]);

      // Uploading the same files again for a retry matches the saved submission.
      const again = [await upload("receipt.png", png), await upload("notes.txt", notes)];

      for (const attachments of [submission.attachments, again.map((file) => file.id)]) {
        const retried = await app.send(
          "/api/v1/submissions",
          { ...submission, attachments },
          cookie,
        );

        expect(await json(retried)).toEqual(receipt);
      }

      await app.runtime.runPromise(Deferred.succeed(app.release, undefined));
      expect((await app.settled(submission.id))?.status).toBe("completed");
      expect(app.state.calls).toBe(1);

      const snapshot = await app.runtime.runPromise(app.chat.snapshot(receipt.sessionId));
      expect(snapshot.messages[0]).toMatchObject({ role: "user", attachments: files });

      const bodies = await app.runtime.runPromise(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;

          return yield* sql<{
            readonly used: number;
          }>`SELECT COUNT(*) AS used FROM api_uploads WHERE submission_id IS NOT NULL AND body IS NOT NULL`;
        }),
      );

      expect(bodies[0]?.used).toBe(0);
    } finally {
      await app.runtime.dispose();
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("when uploads are oversized, unsupported, unnamed, another client's, expired, or reused, refuses them with stable codes", async () => {
    const directory = await mkdtemp(join(tmpdir(), "poppet-web-uploads-"));
    const app = await fixture(directory);

    try {
      const cookie = await app.login();
      const { token } = await app.runtime.runPromise(createToken("phone"));

      const upload = (name: string, body: Uint8Array, credential: "cookie" | "token" = "cookie") =>
        app.handler(
          new Request(`${settings.origin}/api/v1/uploads${name ? `?name=${name}` : ""}`, {
            method: "POST",
            headers: {
              host: new URL(settings.origin).host,
              ...(credential === "cookie"
                ? { origin: settings.origin, cookie }
                : { authorization: `Bearer ${token}` }),
            },
            body,
          }),
        );

      const submit = (attachments: ReadonlyArray<string>) =>
        app.send(
          "/api/v1/submissions",
          { id: randomUUID(), sessionId: null, text: "Look", attachments },
          cookie,
        );

      expect(await failureOf(await upload("big.txt", text(64 * 1024 + 1)))).toEqual([
        413,
        "request_too_large",
      ]);
      expect(await failureOf(await upload("huge.txt", text(5 * 1024 * 1024 + 1)))).toEqual([
        413,
        "request_too_large",
      ]);
      expect(await failureOf(await upload("tool.exe", text(10)))).toEqual([
        415,
        "unsupported_attachment",
      ]);
      expect(await failureOf(await upload("", text(10)))).toEqual([400, "invalid_request"]);

      const foreign = await json<Upload>(await upload("phone.txt", text(10), "token"));
      expect(await failureOf(await submit([foreign.id]))).toEqual([404, "not_found"]);

      const stale = await json<Upload>(await upload("stale.txt", text(10)));
      await app.runtime.runPromise(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`UPDATE api_uploads SET created_at = ${Date.now() - 60 * 60 * 1000 - 1} WHERE id = ${stale.id}`;
        }),
      );
      expect(await failureOf(await submit([stale.id]))).toEqual([410, "upload_expired"]);

      const once = await json<Upload>(await upload("once.txt", text(10)));
      expect((await submit([once.id])).status).toBe(202);
      expect(await failureOf(await submit([once.id]))).toEqual([409, "upload_used"]);
      await app.runtime.runPromise(Deferred.succeed(app.release, undefined));
    } finally {
      await app.runtime.dispose();
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("when an upload expires unused, removes it on the next upload and when the worker starts", async () => {
    const directory = await mkdtemp(join(tmpdir(), "poppet-web-uploads-"));
    let app = await fixture(directory);

    const count = () =>
      app.runtime.runPromise(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;

          return (yield* sql<{
            readonly uploads: number;
          }>`SELECT COUNT(*) AS uploads FROM api_uploads`)[0]?.uploads;
        }),
      );

    const expire = () =>
      app.runtime.runPromise(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`UPDATE api_uploads SET created_at = 0`;
        }),
      );

    try {
      const body = new TextEncoder().encode("note");
      await app.runtime.runPromise(app.chat.upload(webCaller, "first.txt", body));
      await expire();
      await app.runtime.runPromise(app.chat.upload(webCaller, "second.txt", body));
      expect(await count()).toBe(1);

      await expire();
      await app.runtime.dispose();
      app = await fixture(directory);
      expect(await count()).toBe(0);
    } finally {
      await app.runtime.dispose();
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("when concurrent sends share an identifier, deduplicates them across disconnect, reconnect and restart", async () => {
    const directory = await mkdtemp(join(tmpdir(), "poppet-web-"));
    const app = await fixture(directory);
    const submission = { id: randomUUID(), sessionId: null, text: "Hello there" };
    let sessionId = "";

    try {
      const cookie = await app.login();

      const [first, duplicate] = await Promise.all([
        app.send("/api/v1/submissions", submission, cookie),
        app.send("/api/v1/submissions", submission, cookie),
      ]);

      expect(first.status).toBe(202);
      const receipt = await json<Receipt>(first);
      expect(await duplicate.json()).toEqual(receipt);
      sessionId = receipt.sessionId;
      await app.runtime.runPromise(Deferred.await(app.entered));
      const firstStream = await app.send(`/api/v1/sessions/${sessionId}/events`, undefined, cookie);
      const reader = firstStream.body!.getReader();
      const chunk = await reader.read();
      expect(new TextDecoder().decode(chunk.value)).toContain("Hello");
      await reader.cancel();
      expect((await app.runtime.runPromise(app.chat.snapshot(sessionId))).active?.id).toBe(
        submission.id,
      );
      expect(
        (await app.send("/api/v1/submissions", { ...submission, text: "different" }, cookie))
          .status,
      ).toBe(409);
      expect(
        (
          await app.send(
            "/api/v1/submissions",
            { id: randomUUID(), sessionId, text: "second" },
            cookie,
          )
        ).status,
      ).toBe(409);
      const anotherCookie = await app.login();

      const reconnected = await app.send(
        `/api/v1/sessions/${sessionId}/events`,
        undefined,
        anotherCookie,
      );

      const anotherReader = reconnected.body!.getReader();
      expect(new TextDecoder().decode((await anotherReader.read()).value)).toContain(submission.id);
      await anotherReader.cancel();
      await app.runtime.runPromise(Deferred.succeed(app.release, undefined));
      expect((await app.settled(submission.id))?.status).toBe("completed");
      const snapshot = await app.runtime.runPromise(app.chat.snapshot(sessionId));
      expect(snapshot.messages.map((message) => message.text)).toEqual([
        "Hello there",
        "Hello world",
      ]);
      expect(snapshot.active).toBeNull();
      expect(JSON.stringify(snapshot)).not.toContain("provider-only-continuation");
      expect(app.state.calls).toBe(1);
      await app.runtime.runPromise(
        SqlClient.SqlClient.use(
          (sql) =>
            sql`UPDATE web_chat_submissions SET status = 'accepted' WHERE id = ${submission.id}`,
        ),
      );
    } finally {
      await app.runtime.dispose();
    }

    const restarted = await fixture(directory);

    try {
      expect(
        (await restarted.runtime.runPromise(restarted.chat.submit(submission))).sessionId,
      ).toBe(sessionId);
      expect(restarted.state.calls).toBe(0);
      expect(
        (await restarted.runtime.runPromise(restarted.chat.receipt(submission.id)))?.status,
      ).toBe("completed");
      expect(
        (await restarted.runtime.runPromise(restarted.chat.snapshot(sessionId))).messages,
      ).toHaveLength(2);
    } finally {
      await restarted.runtime.dispose();
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("when a tool request interrupts a reply, keeps live text visible and omits empty saved replies", async () => {
    const directory = await mkdtemp(join(tmpdir(), "poppet-web-"));
    const app = await fixture(directory);
    const submission = { id: randomUUID(), sessionId: null, text: "Find the results" };

    try {
      const receipt = await app.runtime.runPromise(app.chat.submit(submission));
      await app.runtime.runPromise(Deferred.await(app.entered));
      const store = await app.runtime.runPromise(Store);

      await app.runtime.runPromise(
        Effect.gen(function* () {
          for (const callId of ["search", "fetch"]) {
            const call = {
              type: "tool-call" as const,
              callId,
              name: callId,
              namespace: "web",
              arguments: "{}",
            };

            yield* store.recordToolCalls(submission.id, {
              output:
                callId === "search"
                  ? [call]
                  : [{ type: "text", text: "Checking the source." }, call],
              continuation: {
                version: 1,
                provider: "test-provider",
                model: "test-model",
                data: {},
              },
              finishReason: "tool-calls",
              usage: null,
            });
            yield* store.startToolCall(submission.id, callId);
            yield* store.finishToolCall(submission.id, callId, {
              status: "completed",
              output: "Results",
            });
          }
        }),
      );

      const during = await app.runtime.runPromise(app.chat.snapshot(receipt.sessionId));
      expect(during.messages.map((message) => message.role)).toEqual(["user"]);
      expect(during.active?.text).toBe("Hello");
      await app.runtime.runPromise(Deferred.succeed(app.release, undefined));
      expect((await app.settled(submission.id))?.status).toBe("completed");
      const completed = await app.runtime.runPromise(app.chat.snapshot(receipt.sessionId));
      expect(completed.active).toBeNull();
      expect(completed.messages.map((message) => message.text)).toEqual([
        "Find the results",
        "Checking the source.",
        "Hello world",
      ]);
    } finally {
      await app.runtime.dispose();
      await rm(directory, { recursive: true, force: true });
    }
  });

  test.each(["stop", "failure", "shutdown"] as const)(
    "when a run ends with %s, settles without saving partial output or replaying the request",
    async (mode) => {
      const directory = await mkdtemp(join(tmpdir(), "poppet-web-"));
      const app = await fixture(directory);
      const submission = { id: randomUUID(), sessionId: null, text: "Please answer" };
      const receipt = await app.runtime.runPromise(app.chat.submit(submission));
      await app.runtime.runPromise(Deferred.await(app.entered));

      try {
        if (mode === "failure") {
          app.state.fail = true;
          await app.runtime.runPromise(Deferred.succeed(app.release, undefined));
        } else if (mode === "stop") {
          const cookie = await app.login();
          expect(
            (await app.send(`/api/v1/sessions/${receipt.sessionId}/stop`, {}, cookie)).status,
          ).toBe(200);
        }

        if (mode !== "shutdown") {
          expect((await app.settled(submission.id))?.status).toBe(
            mode === "failure" ? "failed" : "interrupted",
          );
        }
      } finally {
        await app.runtime.dispose();
      }

      const restarted = await fixture(directory);

      try {
        const saved = await restarted.runtime.runPromise(restarted.chat.submit(submission));
        expect(saved.status).toBe(mode === "failure" ? "failed" : "interrupted");
        expect(restarted.state.calls).toBe(0);

        const snapshot = await restarted.runtime.runPromise(
          restarted.chat.snapshot(receipt.sessionId),
        );

        expect(snapshot.messages.map((message) => message.role)).toEqual(["user"]);
        const store = await restarted.runtime.runPromise(Store);
        expect((await restarted.runtime.runPromise(store.runs(receipt.sessionId)))[0]?.status).toBe(
          mode === "failure" ? "failed" : "interrupted",
        );
      } finally {
        await restarted.runtime.dispose();
        await rm(directory, { recursive: true, force: true });
      }
    },
  );

  test("when a conversation is deleted, refuses it during a reply and removes it with its receipts after", async () => {
    const directory = await mkdtemp(join(tmpdir(), "poppet-web-"));
    const app = await fixture(directory);

    const remove = (id: string, cookie: string, origin = settings.origin) =>
      app.handler(
        new Request(`${settings.origin}/api/v1/sessions/${id}`, {
          method: "DELETE",
          headers: { host: new URL(settings.origin).host, origin, cookie },
        }),
      );

    try {
      const cookie = await app.login();
      const submission = { id: randomUUID(), sessionId: null, text: "Please answer" };
      const receipt = await app.runtime.runPromise(app.chat.submit(submission));
      await app.runtime.runPromise(Deferred.await(app.entered));
      expect((await remove(receipt.sessionId, cookie)).status).toBe(409);

      await app.runtime.runPromise(Deferred.succeed(app.release, undefined));
      expect((await app.settled(submission.id))?.status).toBe("completed");
      expect((await remove(receipt.sessionId, "")).status).toBe(401);
      expect((await remove(receipt.sessionId, cookie, "https://other.test")).status).toBe(403);
      expect((await remove(receipt.sessionId, cookie)).status).toBe(200);

      expect(
        (await app.send(`/api/v1/sessions/${receipt.sessionId}`, undefined, cookie)).status,
      ).toBe(404);
      expect(
        (await app.send(`/api/v1/submissions/${submission.id}`, undefined, cookie)).status,
      ).toBe(404);
      expect(await (await app.send("/api/v1/sessions", undefined, cookie)).json()).toEqual([]);
      expect((await remove(receipt.sessionId, cookie)).status).toBe(404);
    } finally {
      await app.runtime.dispose();
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("when the proxy preserves the public Host, serves the protected API over TCP", async () => {
    const directory = await mkdtemp(join(tmpdir(), "poppet-web-"));
    const app = await fixture(directory);

    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (request) => app.handler(request),
    });

    try {
      expect((await fetch(server.url)).status).toBe(403);

      const headers = {
        host: "chat.example.test",
        origin: settings.origin,
        "content-type": "application/json",
      };

      const page = await fetch(server.url, { headers });
      expect(await page.text()).toBe("<h1>Poppet</h1>");

      const login = await fetch(new URL("/api/v1/login", server.url), {
        method: "POST",
        headers,
        body: JSON.stringify({ key: accessKey }),
      });

      expect(login.status).toBe(200);
      const cookie = login.headers.get("set-cookie")!.split(";")[0]!;

      const sessions = await fetch(new URL("/api/v1/sessions", server.url), {
        headers: { ...headers, cookie },
      });

      expect(await sessions.json()).toEqual([]);
    } finally {
      await server.stop(true);
      await app.runtime.dispose();
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("when configuring an HTTP origin or listener hostname, permits only loopback addresses", () => {
    const valid = Schema.is(WebSettings);
    expect(valid({ ...settings, origin: "http://127.0.0.1:8080" })).toBe(true);
    expect(valid({ ...settings, origin: "http://192.168.1.20:8080" })).toBe(false);
    expect(valid({ ...settings, origin: "https://chat.example.test/path" })).toBe(false);
    expect(valid({ ...settings, hostname: "localhost" })).toBe(true);
    expect(valid({ ...settings, hostname: "::1" })).toBe(true);
    expect(valid({ ...settings, hostname: "0.0.0.0" })).toBe(false);
    expect(valid({ ...settings, hostname: "192.168.1.10" })).toBe(false);
  });

  test("when Host is missing or mismatched, rejects with 403 and accepts case-insensitive matches", async () => {
    const directory = await mkdtemp(join(tmpdir(), "poppet-web-host-"));
    const app = await fixture(directory);

    try {
      expect((await app.handler(new Request(`${settings.origin}/`))).status).toBe(403);
      expect(
        (
          await app.handler(
            new Request(`${settings.origin}/`, {
              headers: { host: "CHAT.EXAMPLE.TEST" },
            }),
          )
        ).status,
      ).toBe(200);
    } finally {
      await app.runtime.dispose();
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("when a session is renamed without changing updated_at, changes its SSE marker", async () => {
    const directory = await mkdtemp(join(tmpdir(), "poppet-web-rename-"));
    const app = await fixture(directory);

    try {
      const store = await app.runtime.runPromise(Store);

      const session = await app.runtime.runPromise(
        store.createSession("test-provider", "test-model"),
      );

      const before = await app.runtime.runPromise(app.chat.marker(session.id));
      await app.runtime.runPromise(store.renameSession(session.id, "Renamed conversation"));
      const after = await app.runtime.runPromise(app.chat.marker(session.id));

      expect(after).not.toBe(before);
    } finally {
      await app.runtime.dispose();
      await rm(directory, { recursive: true, force: true });
    }
  });
});

describe.concurrent("createClient", () => {
  test.each([
    [null, null, "Request failed (HTTP 502)."],
    [{ code: 502, message: "Gateway unavailable" }, null, "Gateway unavailable"],
    [{ code: "future_code", message: [] }, "future_code", "Request failed (HTTP 502)."],
  ] as const)(
    "when a proxy returns %j, reports an API error with the HTTP status and valid fields",
    async (body, code, message) => {
      const client = createClient({ fetch: async () => Response.json(body, { status: 502 }) });
      const request = client.sessions();
      await expect(request).rejects.toBeInstanceOf(ApiError);
      await expect(request).rejects.toMatchObject({ status: 502, code, message });
    },
  );

  test("when used against the listener, sends a message, reports failures with their code, and signs in an integration with a token", async () => {
    const directory = await mkdtemp(join(tmpdir(), "poppet-web-"));
    const app = await fixture(directory);
    let cookie = "";

    const client = createClient({
      baseUrl: settings.origin,
      fetch: async (input, init) => {
        const headers = new Headers(init.headers);
        headers.set("host", new URL(settings.origin).host);
        headers.set("origin", settings.origin);
        headers.set("cookie", cookie);
        const response = await app.handler(new Request(input, { ...init, headers }));
        cookie = response.headers.get("set-cookie")?.split(";")[0] ?? cookie;

        return response;
      },
    });

    try {
      await expect(client.sessions()).rejects.toBeInstanceOf(ApiError);
      await expect(client.sessions()).rejects.toMatchObject({ status: 401, code: "unauthorized" });

      await client.login(accessKey);
      const receipt = await client.submit({ id: randomUUID(), sessionId: null, text: "Hello" });
      expect(receipt.status).toBe("accepted");
      await app.runtime.runPromise(Deferred.succeed(app.release, undefined));
      await app.settled(receipt.id);

      expect((await client.receipt(receipt.id)).status).toBe("completed");
      expect((await client.sessionList("chat")).sessions.map((session) => session.id)).toEqual([
        receipt.sessionId,
      ]);
      expect((await client.snapshot(receipt.sessionId)).messages.map((m) => m.text)).toEqual([
        "Hello",
        "Hello world",
      ]);
      expect(await client.remove(receipt.sessionId)).toEqual({ ok: true });
      await expect(client.snapshot(receipt.sessionId)).rejects.toMatchObject({
        status: 404,
        code: "not_found",
      });

      const { token } = await app.runtime.runPromise(createToken("script"));

      // An integration sends only its token: no cookie and no Origin.
      const integration = createClient({
        baseUrl: settings.origin,
        token,
        fetch: (input, init) => {
          const headers = new Headers(init.headers);
          headers.set("host", new URL(settings.origin).host);

          return app.handler(new Request(input, { ...init, headers }));
        },
      });

      expect(await integration.sessions()).toEqual([]);
      expect(
        await integration.upload("note.txt", new TextEncoder().encode("Remember the milk")),
      ).toMatchObject({ name: "note.txt", mediaType: "text/plain", size: 17 });
    } finally {
      await app.runtime.dispose();
      await rm(directory, { recursive: true, force: true });
    }
  });
});
