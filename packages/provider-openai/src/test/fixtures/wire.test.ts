import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ProviderEnvironment, completeModel } from "@poppet/provider";
import type { ModelDescription, ModelEvent, ModelRequest } from "@poppet/provider";
import { chatCompletionsModel, openAIClient, responsesModel } from "@poppet/provider/protocol";
import { Console, Deferred, Effect, Fiber, Layer, Redacted, Stream } from "effect";

import { CredentialStoreLive } from "#src/auth/credentials";
import { ChatGPTAuth, ChatGPTAuthLive } from "#src/auth/service";
import { ConnectionError } from "#src/connection";
import { ChatGPTModel, makeChatGPTModel } from "#src/model/service";
import { makeOAuthClient, OAuthClient } from "#src/oauth/client";
import type { HttpFetch } from "#src/oauth/http";
import { BrowserSignIn, makeBrowserSignIn } from "#src/sign-in/service";
import { createControls } from "#src/test/fixtures/controls";
import { makeOAuthProvider } from "#src/test/fixtures/oauth";
import { scopedWireServer } from "#src/test/fixtures/wire";

const localFetch: HttpFetch = (input, init) => fetch(input, { ...init, redirect: "error" });

const description = (id = "test-model"): ModelDescription => ({
  provider: "openai-chatgpt",
  id,
  name: id,
  capabilities: {
    tools: true,
    images: false,
    generationSettings: [],
    contextWindow: null,
    maxOutputTokens: null,
  },
});

const toolRequest: ModelRequest = {
  sessionId: "wire-session",
  instructions: "Use tools when asked.",
  messages: [{ role: "user", text: "Check memory." }],
  tools: [
    {
      name: "memory",
      namespace: "poppet_memory",
      description: "Read memory.",
      parameters: { type: "object", properties: {}, additionalProperties: false },
    },
  ],
  settings: {},
};

describe("startWireServer", () => {
  test.each(["responses", "chat-completions"] as const)(
    "when %s streams a text and tool turn, decodes deltas, tool call, continuation, and usage",
    async (protocol) => {
      const events = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const server = yield* scopedWireServer({
              steps: [
                {
                  type: "turn",
                  turn: {
                    textDeltas: ["Checking ", "now."],
                    toolCalls: [
                      {
                        callId: "call_wire_1",
                        name: "memory",
                        namespace: "poppet_memory",
                        arguments: "{}",
                      },
                    ],
                    usage: { inputTokens: 14, outputTokens: 9 },
                  },
                },
              ],
            });

            const client = openAIClient({
              key: Redacted.make("test-key"),
              baseUrl: `${server.url}/v1`,
              http: localFetch,
            });

            const model =
              protocol === "responses"
                ? responsesModel(description(), client)
                : chatCompletionsModel(description(), client);

            const collected = yield* Stream.runCollect(model.stream(toolRequest));
            expect(server.requests).toHaveLength(1);

            return [...collected];
          }),
        ),
      );

      expect(events.filter((event) => event.type === "text-delta")).toEqual([
        { type: "text-delta", text: "Checking " },
        { type: "text-delta", text: "now." },
      ]);
      const completed = events.find((event) => event.type === "completed");
      expect(completed).toBeDefined();
      expect(completed?.type === "completed" ? completed.response : null).toMatchObject({
        output: [
          { type: "text", text: "Checking now." },
          {
            type: "tool-call",
            callId: "call_wire_1",
            name: "memory",
            namespace: "poppet_memory",
            arguments: "{}",
          },
        ],
        finishReason: "tool-calls",
        usage: { inputTokens: 14, outputTokens: 9 },
      });
    },
  );

  test.each([
    ["responses", "malformed", ['event: response.completed\ndata: {"bad": true}\n\n']],
    [
      "responses",
      "premature-eof",
      [
        'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"hi"}\n\n',
      ],
    ],
    ["chat-completions", "malformed", ['data: {"choices":"not-an-array"}\n\n']],
    [
      "chat-completions",
      "premature-eof",
      [
        'data: {"id":"c1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"content":"hi"},"finish_reason":null}]}\n\n',
      ],
    ],
  ] as const)(
    "when %s receives %s SSE frames, fails with a typed ProviderError",
    async (protocol, _kind, frames) => {
      const error = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const server = yield* scopedWireServer({
              steps: [{ type: "raw-sse", frames }],
            });

            const client = openAIClient({
              key: Redacted.make("test-key"),
              baseUrl: `${server.url}/v1`,
              http: localFetch,
            });

            const model =
              protocol === "responses"
                ? responsesModel(description(), client)
                : chatCompletionsModel(description(), client);

            return yield* completeModel(model, toolRequest).pipe(Effect.flip);
          }),
        ),
      );

      expect(error._tag).toBe("ProviderError");
      expect(error.reason).toBe("interrupted");
    },
  );

  test.each(["responses", "chat-completions"] as const)(
    "when %s returns HTTP 429 with Retry-After, maps to rate-limit with one inference request",
    async (protocol) => {
      const result = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const server = yield* scopedWireServer({
              steps: [
                {
                  type: "http-error",
                  status: 429,
                  headers: { "Retry-After": "12" },
                  body: { error: { message: "Rate limit exceeded", type: "rate_limit_error" } },
                },
              ],
            });

            const client = openAIClient({
              key: Redacted.make("test-key"),
              baseUrl: `${server.url}/v1`,
              http: localFetch,
            });

            const model =
              protocol === "responses"
                ? responsesModel(description(), client)
                : chatCompletionsModel(description(), client);

            const error = yield* completeModel(model, toolRequest).pipe(Effect.flip);

            return { error, requestCount: server.requests.length };
          }),
        ),
      );

      expect(result.error.reason).toBe("rate-limit");
      expect(result.error.status).toBe(429);
      expect(result.requestCount).toBe(1);
    },
  );

  test("when the server flushes a partial event and stalls, interrupting the consumer cancels the server stream", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const onFlushed = yield* Deferred.make<void>();
          const onCancelled = yield* Deferred.make<void>();
          const firstEvent = yield* Deferred.make<ModelEvent>();

          const server = yield* scopedWireServer({
            steps: [
              {
                type: "stall",
                initialFrames: [
                  'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"partial"}\n\n',
                ],
                onFlushed,
                onCancelled,
              },
            ],
          });

          const client = openAIClient({
            key: Redacted.make("test-key"),
            baseUrl: `${server.url}/v1`,
            http: localFetch,
          });

          const model = responsesModel(description(), client);

          const consumer = yield* Stream.runForEach(model.stream(toolRequest), (event) =>
            Deferred.succeed(firstEvent, event).pipe(Effect.asVoid),
          ).pipe(Effect.forkChild);

          yield* Deferred.await(onFlushed);
          const received = yield* Deferred.await(firstEvent);
          expect(received).toEqual({ type: "text-delta", text: "partial" });

          yield* Fiber.interrupt(consumer);
          yield* Deferred.await(onCancelled);
        }),
      ),
    );
  });

  test("when a ChatGPT token expires, refreshes through local OAuth and uses the rotated token on the next request", async () => {
    const directory = await mkdtemp(join(tmpdir(), "poppet-wire-oauth-"));
    const controls = createControls();
    controls.expireAccess = true;
    const oauth = await makeOAuthProvider(controls);

    const localConsole: Console.Console = {
      ...console,
      log: () => undefined,
      error: () => undefined,
    };

    let serverUrl = "";

    try {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const server = yield* scopedWireServer({
              steps: [
                {
                  type: "turn",
                  turn: { text: "Refreshed answer.", usage: { inputTokens: 5, outputTokens: 3 } },
                },
              ],
              extraHandler: oauth.handle,
            });

            serverUrl = server.url;

            const http: HttpFetch = (input, init) => {
              const request =
                input instanceof Request
                  ? new Request(input, init)
                  : new Request(input.toString(), init);

              const url = new URL(request.url);

              if (url.origin === "https://api.openai.com") {
                return fetch(new Request(new URL(url.pathname, server.url).toString(), request), {
                  redirect: "error",
                });
              }

              return fetch(request, { redirect: "error" });
            };

            const browser = makeBrowserSignIn((url) =>
              Effect.tryPromise({
                try: async (signal) => {
                  const redirect = await fetch(url, { signal, redirect: "manual" });
                  const callback = new URL(redirect.headers.get("location") ?? "");
                  await fetch(callback, { signal, redirect: "error" });
                },
                catch: () =>
                  new ConnectionError({ reason: "callback", message: "Test browser failed." }),
              }),
            );

            const dependencies = Layer.mergeAll(
              Layer.succeed(ProviderEnvironment, {
                applicationName: "Poppet",
                dataDirectory: directory,
              }),
              Layer.effect(OAuthClient, makeOAuthClient(http, server.url)),
              Layer.succeed(BrowserSignIn, browser),
            );

            const storage = CredentialStoreLive.pipe(Layer.provideMerge(dependencies));
            const auth = ChatGPTAuthLive.pipe(Layer.provideMerge(storage));

            const runtime = Layer.effect(ChatGPTModel, makeChatGPTModel(http)).pipe(
              Layer.provideMerge(auth),
            );

            yield* Effect.gen(function* () {
              const authService = yield* ChatGPTAuth;
              yield* authService.login({
                noBrowser: false,
                callbackPort: null,
                paste: Effect.never,
              });

              const modelService = yield* ChatGPTModel;
              const resolved = yield* modelService.resolve("test-model");

              const response = yield* completeModel(resolved, {
                sessionId: "oauth-wire",
                instructions: "",
                messages: [{ role: "user", text: "Hello" }],
                tools: [],
                settings: {},
              });

              expect(response.output).toEqual([{ type: "text", text: "Refreshed answer." }]);
            }).pipe(Effect.provide(runtime), Effect.provideService(Console.Console, localConsole));

            expect(oauth.grants.map((grant) => grant.get("grant_type"))).toEqual([
              "authorization_code",
              "refresh_token",
            ]);
            const modelRequest = server.requests.find((req) => req.pathname === "/v1/responses");
            expect(modelRequest?.headers.authorization).toBe("Bearer test-access-2");
          }),
        ),
      );

      // Verify listener was released on scope exit.
      await expect(fetch(`${serverUrl}/v1/models`, { redirect: "error" })).rejects.toThrow();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
