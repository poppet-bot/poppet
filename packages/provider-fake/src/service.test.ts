import { describe, expect, test } from "bun:test";

import { Provider, completeModel } from "@poppet/provider";
import type { ModelEvent, ModelRequest } from "@poppet/provider";
import { Effect, Stream } from "effect";

import { parseFakeScript } from "#src/schema";
import { createFakeProvider } from "#src/service";

const request = (
  messages: ModelRequest["messages"],
  tools: ModelRequest["tools"] = [],
): ModelRequest => ({
  sessionId: "session-1",
  instructions: "Be concise.",
  messages,
  tools,
  settings: {},
});

describe("createFakeProvider", () => {
  test("when scripted with deltas, tool calls, continuation, and usage, emits events and records requests", async () => {
    const fake = createFakeProvider({
      name: "two-turn-tool",
      turns: [
        {
          reasoningDeltas: ["Checking memory."],
          textDeltas: ["Let me ", "check."],
          toolCalls: [
            {
              callId: "call_1",
              name: "memory",
              namespace: "poppet_memory",
              arguments: '{"action":"list"}',
            },
          ],
          continuationData: { turn: 1 },
          usage: { inputTokens: 12, outputTokens: 8 },
        },
        {
          text: "No saved facts yet.",
          continuationData: { turn: 2 },
          usage: { inputTokens: 20, outputTokens: 5 },
        },
      ],
    });

    const firstEvents = await Effect.runPromise(
      Effect.gen(function* () {
        const provider = yield* Provider;
        const model = yield* provider.resolve("fake-model");

        return yield* Stream.runCollect(
          model.stream(request([{ role: "user", text: "What do you remember?" }])),
        );
      }).pipe(Effect.provide(fake.layer)),
    );

    const events: ReadonlyArray<ModelEvent> = [...firstEvents];
    expect(events.slice(0, 3)).toEqual([
      { type: "reasoning-delta", text: "Checking memory." },
      { type: "text-delta", text: "Let me " },
      { type: "text-delta", text: "check." },
    ]);
    expect(events[3]).toEqual({
      type: "completed",
      response: {
        output: [
          { type: "text", text: "Let me check." },
          {
            type: "tool-call",
            callId: "call_1",
            name: "memory",
            namespace: "poppet_memory",
            arguments: '{"action":"list"}',
          },
        ],
        continuation: { version: 1, provider: "fake", model: "fake-model", data: { turn: 1 } },
        finishReason: "tool-calls",
        usage: { inputTokens: 12, outputTokens: 8 },
      },
    });

    const second = await Effect.runPromise(
      Effect.gen(function* () {
        const provider = yield* Provider;
        const model = yield* provider.resolve("fake-model");

        return yield* completeModel(
          model,
          request([
            { role: "user", text: "What do you remember?" },
            {
              role: "assistant",
              output: [
                {
                  type: "tool-call",
                  callId: "call_1",
                  name: "memory",
                  namespace: "poppet_memory",
                  arguments: '{"action":"list"}',
                },
              ],
              continuation: {
                version: 1,
                provider: "fake",
                model: "fake-model",
                data: { turn: 1 },
              },
            },
            { role: "tool", callId: "call_1", output: '{"facts":[]}' },
          ]),
        );
      }).pipe(Effect.provide(fake.layer)),
    );

    expect(second.output).toEqual([{ type: "text", text: "No saved facts yet." }]);
    expect(fake.requests).toHaveLength(2);
    expect(fake.requests[1]!.messages.at(-1)).toEqual({
      role: "tool",
      callId: "call_1",
      output: '{"facts":[]}',
    });
  });

  test("when a turn scripts a provider error, fails the stream with that reason", async () => {
    const fake = createFakeProvider({
      name: "rate-limit-script",
      turns: [
        {
          textDeltas: ["partial"],
          error: { reason: "rate-limit", message: "Too many requests", status: 429 },
        },
      ],
    });

    const received: Array<ModelEvent> = [];

    const error = await Effect.runPromise(
      Stream.runForEach(fake.model().stream(request([{ role: "user", text: "Hi" }])), (event) =>
        Effect.sync(() => {
          received.push(event);
        }),
      ).pipe(Effect.flip),
    );

    expect(received).toEqual([{ type: "text-delta", text: "partial" }]);
    expect(error).toMatchObject({
      provider: "fake",
      reason: "rate-limit",
      message: "Too many requests",
      status: 429,
    });
  });

  test("when extra turns exceed the script, fails with a message identifying the exhausted script", async () => {
    const fake = createFakeProvider({
      name: "single-turn-script",
      turns: [{ text: "Only once." }],
    });

    await Effect.runPromise(
      completeModel(fake.model(), request([{ role: "user", text: "First" }])),
    );

    const error = await Effect.runPromise(
      completeModel(fake.model(), request([{ role: "user", text: "Second" }])).pipe(Effect.flip),
    );

    expect(error.reason).toBe("invalid-request");
    expect(error.message).toContain("single-turn-script");
    expect(error.message).toContain("exhausted after 1 turn");
  });
});

describe("parseFakeScript", () => {
  test("when JSON is invalid or malformed, returns an invalid-request ProviderError", async () => {
    const badJson = await Effect.runPromise(parseFakeScript("{", "broken.json").pipe(Effect.flip));
    expect(badJson.reason).toBe("invalid-request");
    expect(badJson.message).toContain("broken.json");

    const badSchema = await Effect.runPromise(
      parseFakeScript(JSON.stringify({ turns: [{ unknown: true }] }), "bad-schema.json").pipe(
        Effect.flip,
      ),
    );

    expect(badSchema.reason).toBe("invalid-request");
    expect(badSchema.message).toContain("bad-schema.json");
  });
});
