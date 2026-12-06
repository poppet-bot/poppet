import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ModelDescription, ModelRequest } from "@poppet/provider";
import { openAIClient, responsesModel } from "@poppet/provider/protocol";
import { Effect, Redacted, Stream } from "effect";

import type { HttpFetch } from "#src/oauth/http";
import {
  captureStreamFixture,
  loadRecordedFixture,
  replayFixtureStep,
} from "#src/test/fixtures/recording";
import { scopedWireServer } from "#src/test/fixtures/wire";

const localFetch: HttpFetch = (input, init) => fetch(input, { ...init, redirect: "error" });

const fixturePath = join(import.meta.dir, "recordings/responses-tool-call.json");

const modelDescription: ModelDescription = {
  provider: "openai-chatgpt",
  id: "gpt-5.4-mini",
  name: "GPT-5.4 Mini",
  capabilities: {
    tools: true,
    images: false,
    generationSettings: [],
    contextWindow: null,
    maxOutputTokens: null,
  },
};

const syntheticRequest: ModelRequest = {
  sessionId: "replay-session",
  instructions: "Use the lookup_status tool once.",
  messages: [{ role: "user", text: "Check synthetic status." }],
  tools: [
    {
      name: "lookup_status",
      namespace: null,
      description: "Return a synthetic status value.",
      parameters: {
        type: "object",
        properties: { target: { type: "string" } },
        required: ["target"],
        additionalProperties: false,
      },
    },
  ],
  settings: { reasoningSummary: true },
};

describe("loadRecordedFixture", () => {
  test("when replaying a committed tool-call fixture twice without credentials, produces identical events, tool linkage, completion, and usage", async () => {
    const [firstRun, secondRun] = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const recorded = yield* loadRecordedFixture(fixturePath);

          const server = yield* scopedWireServer({
            steps: [replayFixtureStep(recorded), replayFixtureStep(recorded)],
          });

          const client = openAIClient({
            key: Redacted.make("offline-placeholder"),
            baseUrl: `${server.url}/v1`,
            http: localFetch,
          });

          const model = responsesModel(modelDescription, client);

          const first = [...(yield* Stream.runCollect(model.stream(syntheticRequest)))];
          const second = [...(yield* Stream.runCollect(model.stream(syntheticRequest)))];

          return [first, second] as const;
        }),
      ),
    );

    expect(firstRun).toEqual(secondRun);
    expect(firstRun.filter((event) => event.type === "reasoning-delta")).toEqual([
      { type: "reasoning-delta", text: "Checking synthetic status." },
    ]);
    expect(firstRun.filter((event) => event.type === "text-delta")).toEqual([
      { type: "text-delta", text: "Looking up " },
      { type: "text-delta", text: "status." },
    ]);

    const completed = firstRun.at(-1);
    expect(completed?.type).toBe("completed");
    expect(completed?.type === "completed" ? completed.response : null).toMatchObject({
      output: [
        { type: "text", text: "Looking up status." },
        {
          type: "tool-call",
          callId: "call_fixture_1",
          name: "lookup_status",
          namespace: null,
          arguments: '{"target":"demo"}',
        },
      ],
      finishReason: "tool-calls",
      usage: { inputTokens: 42, outputTokens: 19 },
    });
  });
});

describe("captureStreamFixture", () => {
  test("when headers and payloads contain recognizable secrets, strips all secrets from the fixture and command output while preserving tool-call linkage", async () => {
    const directory = await mkdtemp(join(tmpdir(), "poppet-capture-test-"));
    const outputPath = join(directory, "captured.json");

    const secrets = [
      "sk-live-planted-secret-987654321",
      "session_cookie_secret_xyz",
      "org-private-account-42",
      "owner.private@example.com",
      "opaque-encrypted-reasoning-blob-secret",
      "call_live_sensitive_999",
      "resp_live_sensitive_888",
    ];

    const rawSse = [
      `event: response.output_item.done\ndata: ${JSON.stringify({
        type: "response.output_item.done",
        output_index: 0,
        item: {
          type: "reasoning",
          id: "rs_live_111",
          summary: [{ type: "summary_text", text: "Contact owner.private@example.com" }],
          encrypted_content: "opaque-encrypted-reasoning-blob-secret",
        },
      })}\n\n`,
      `event: response.output_item.done\ndata: ${JSON.stringify({
        type: "response.output_item.done",
        output_index: 1,
        item: {
          type: "function_call",
          id: "fc_live_222",
          call_id: "call_live_sensitive_999",
          name: "lookup_status",
          arguments: '{"target":"demo"}',
          status: "completed",
        },
      })}\n\n`,
      `event: response.completed\ndata: ${JSON.stringify({
        type: "response.completed",
        response: {
          id: "resp_live_sensitive_888",
          status: "completed",
          organization: "org-private-account-42",
          email: "owner.private@example.com",
          output: [
            {
              type: "reasoning",
              id: "rs_live_111",
              summary: [{ type: "summary_text", text: "Contact owner.private@example.com" }],
              encrypted_content: "opaque-encrypted-reasoning-blob-secret",
            },
            {
              type: "function_call",
              id: "fc_live_222",
              call_id: "call_live_sensitive_999",
              name: "lookup_status",
              arguments: '{"target":"demo"}',
              status: "completed",
            },
          ],
          usage: { input_tokens: 10, output_tokens: 5 },
          error: null,
        },
      })}\n\n`,
      "data: [DONE]\n\n",
    ].join("");

    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () =>
        new Response(rawSse, {
          status: 200,
          headers: {
            "Content-Type": "text/event-stream",
            "Cache-Control": "no-cache",
            Authorization: "Bearer sk-live-planted-secret-987654321",
            "Set-Cookie": "sid=session_cookie_secret_xyz; HttpOnly",
            "OpenAI-Organization": "org-private-account-42",
            "X-Account-Email": "owner.private@example.com",
          },
        }),
    });

    try {
      const { summary } = await captureStreamFixture({
        protocol: "responses",
        baseUrl: `${server.url.origin}/v1`,
        apiKey: "sk-live-planted-secret-987654321",
        model: "gpt-5.4-mini",
        outputPath,
        http: localFetch,
      });

      const saved = await readFile(outputPath, "utf8");

      for (const secret of secrets) {
        expect(saved).not.toContain(secret);
        expect(summary).not.toContain(secret);
      }

      // Replay the captured fixture through the real Responses decoder to verify tool-call linkage survived sanitization.
      const replayed = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const loaded = yield* loadRecordedFixture(outputPath);
            const replayServer = yield* scopedWireServer({ steps: [replayFixtureStep(loaded)] });

            const client = openAIClient({
              key: Redacted.make("offline-placeholder"),
              baseUrl: `${replayServer.url}/v1`,
              http: localFetch,
            });

            const model = responsesModel(modelDescription, client);

            return [...(yield* Stream.runCollect(model.stream(syntheticRequest)))];
          }),
        ),
      );

      const completed = replayed.at(-1);
      expect(completed?.type).toBe("completed");
      expect(completed?.type === "completed" ? completed.response.output : []).toEqual([
        {
          type: "tool-call",
          callId: "call_fixture_1",
          name: "lookup_status",
          namespace: null,
          arguments: '{"target":"demo"}',
        },
      ]);
    } finally {
      await server.stop(true);
      await rm(directory, { recursive: true, force: true });
    }
  });
});
