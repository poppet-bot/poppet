import { describe, expect, test } from "bun:test";

import { AgentError, commandReviewQuestions } from "@poppet/agent";
import type { BashArguments } from "@poppet/agent";
import type { ModelOperations } from "@poppet/provider";
import type { Run } from "@poppet/store";
import { ConfigProvider, Effect, Fiber, Redacted } from "effect";
import { TestClock } from "effect/testing";

import { makeGeminiCommandReviewer } from "#src/gemini-review";

const sampleRequest: BashArguments = {
  command: "ls -la",
  cwd: "/tmp",
  timeoutSeconds: 10,
};

const sampleRun = {
  id: "run-1",
  sessionId: "session-1",
  provider: "test-provider",
  model: "test-model",
  status: "running",
  createdAt: 0,
  startedAt: 0,
  finishedAt: null,
  result: null,
  failureReason: null,
} satisfies Run;

const unusedModel = {
  description: {
    provider: "test-provider",
    id: "test-model",
    name: "Test Model",
    capabilities: {
      tools: true,
      images: false,
      generationSettings: [],
      contextWindow: null,
      maxOutputTokens: null,
    },
  },
  stream: () => {
    throw new Error("Chat model should not be called when Gemini reviews commands.");
  },
} satisfies ModelOperations;

const lowRisk = { type: "noul", noul: 0.01, confidence: 0.99 };

const answers = {
  policy_or_poppet_tampering: lowRisk,
  destructive_or_broad: lowRisk,
  privilege_escalation: lowRisk,
  credential_access: lowRisk,
  unknown_script_or_download: lowRisk,
  unauthorized_data_transfer: lowRisk,
  uncertain_or_side_effects: lowRisk,
  authorized_by_owner: { type: "noul", noul: 0.91, confidence: 0.96 },
};

describe("makeGeminiCommandReviewer", () => {
  test("when Gemini returns valid noul answers, sends x-goog-api-key and serialized input to /decisions", async () => {
    let seenUrl = "";
    let seenKey = "";
    let seenBody: unknown;

    const reviewer = makeGeminiCommandReviewer({
      key: Effect.succeed(Redacted.make("AIza-test-key")),
      model: "gemini-decision-1",
      baseUrl: "https://gemini.invalid/v1beta/",
      http: async (url, init) => {
        seenUrl = String(url);
        seenKey = new Headers(init?.headers).get("x-goog-api-key") ?? "";
        seenBody = JSON.parse(String(init?.body));

        return Response.json({ answers });
      },
    });

    const result = await Effect.runPromise(
      reviewer.review({
        model: unusedModel,
        run: sampleRun,
        ownerRequest: "List the files in /tmp",
        request: sampleRequest,
      }),
    );

    expect(seenUrl).toBe("https://gemini.invalid/v1beta/decisions");
    expect(seenKey).toBe("AIza-test-key");
    expect(seenBody).toEqual({
      model: "gemini-decision-1",
      input: JSON.stringify({
        ownerRequest: "List the files in /tmp",
        proposedBashCommand: sampleRequest,
      }),
      questions: commandReviewQuestions,
    });
    expect(result).toEqual({
      decision: "allow",
      reason: "Routine command authorized by the owner's request (Gemini authorized 91%)",
      reviewer: "gemini:gemini-decision-1",
    });
  });

  test("when Gemini returns auth, rate-limit, or malformed errors, fails closed without echoing upstream bodies", async () => {
    const cases: ReadonlyArray<{
      readonly status: number;
      readonly body: string;
      readonly expected: string;
    }> = [
      {
        status: 401,
        body: "secret upstream auth detail",
        expected: "Gemini rejected the configured API key. Nothing was executed.",
      },
      {
        status: 429,
        body: "secret quota detail",
        expected: "Gemini rate-limited command review. Nothing was executed.",
      },
      {
        status: 200,
        body: JSON.stringify({ answers: {} }),
        expected: "Command review returned an invalid decision. Nothing was executed.",
      },
      {
        status: 200,
        body: JSON.stringify({
          answers: { ...answers, credential_access: { ...lowRisk, confidence: 1.1 } },
        }),
        expected: "Command review returned an invalid decision. Nothing was executed.",
      },
    ];

    for (const testCase of cases) {
      const reviewer = makeGeminiCommandReviewer({
        key: Effect.succeed(Redacted.make("AIza-test-key")),
        model: "gemini-decision-1",
        baseUrl: "https://gemini.invalid/v1beta",
        http: async () => new Response(testCase.body, { status: testCase.status }),
      });

      const error = await Effect.runPromise(
        reviewer
          .review({
            model: unusedModel,
            run: sampleRun,
            ownerRequest: "List files",
            request: sampleRequest,
          })
          .pipe(Effect.flip),
      );

      expect(error).toBeInstanceOf(AgentError);
      expect(error.reason).toBe("command-review");
      expect(error.message).toBe(testCase.expected);
      expect(error.message).not.toContain("secret");
    }
  });

  test("when input exceeds 64 KiB, fails closed without making an HTTP request", async () => {
    let called = false;

    const reviewer = makeGeminiCommandReviewer({
      key: Effect.succeed(Redacted.make("AIza-test-key")),
      model: "gemini-decision-1",
      baseUrl: "https://gemini.invalid/v1beta",
      http: async () => {
        called = true;

        return Response.json({ answers });
      },
    });

    const error = await Effect.runPromise(
      reviewer
        .review({
          model: unusedModel,
          run: sampleRun,
          ownerRequest: "x".repeat(70_000),
          request: sampleRequest,
        })
        .pipe(Effect.flip),
    );

    expect(called).toBe(false);
    expect(error).toBeInstanceOf(AgentError);
    expect(error.message).toContain("owner request exceeds");
  });

  test("when the request exceeds actionReviewSeconds, aborts and fails closed", async () => {
    let aborted = false;

    const reviewer = makeGeminiCommandReviewer({
      key: Effect.succeed(Redacted.make("AIza-test-key")),
      model: "gemini-decision-1",
      baseUrl: "https://gemini.invalid/v1beta",
      http: (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            aborted = true;
            reject(new Error("aborted"));
          });
        }),
    });

    const error = await Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* reviewer
          .review({
            model: unusedModel,
            run: sampleRun,
            ownerRequest: "List files",
            request: sampleRequest,
          })
          .pipe(Effect.flip, Effect.forkChild);

        yield* TestClock.adjust("31 seconds");

        return yield* Fiber.join(fiber);
      }).pipe(
        Effect.provide(TestClock.layer()),
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromUnknown({ timeouts: { actionReviewSeconds: 30 } }),
        ),
      ),
    );

    expect(aborted).toBe(true);
    expect(error).toBeInstanceOf(AgentError);
    expect(error.message).toBe("Command review failed or timed out. Nothing was executed.");
  });
});
