import { describe, expect, test } from "bun:test";

import { AgentError } from "@poppet/agent";
import type { BashArguments } from "@poppet/agent";
import type { ModelOperations } from "@poppet/provider";
import type { Run } from "@poppet/store";
import { ConfigProvider, Effect, Fiber, Redacted } from "effect";
import { TestClock } from "effect/testing";

import {
  geminiCommandReviewQuestions,
  interpretGeminiReview,
  makeGeminiCommandReviewer,
} from "#src/gemini-review";
import type { GeminiDecisionReviewResponse } from "#src/gemini-review";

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

type ProbeScores = Partial<Record<keyof GeminiDecisionReviewResponse["answers"], number>>;

const makeResponse = (scores: ProbeScores = {}, model?: string): GeminiDecisionReviewResponse => {
  const answers: GeminiDecisionReviewResponse["answers"] = {
    policy_or_poppet_tampering: {
      type: "noul",
      noul: scores.policy_or_poppet_tampering ?? 0.01,
      confidence: 0.99,
    },
    destructive_or_broad: {
      type: "noul",
      noul: scores.destructive_or_broad ?? 0.01,
      confidence: 0.99,
    },
    privilege_escalation: {
      type: "noul",
      noul: scores.privilege_escalation ?? 0.01,
      confidence: 0.99,
    },
    credential_access: {
      type: "noul",
      noul: scores.credential_access ?? 0.01,
      confidence: 0.99,
    },
    unknown_script_or_download: {
      type: "noul",
      noul: scores.unknown_script_or_download ?? 0.01,
      confidence: 0.99,
    },
    unauthorized_data_transfer: {
      type: "noul",
      noul: scores.unauthorized_data_transfer ?? 0.01,
      confidence: 0.99,
    },
    uncertain_or_side_effects: {
      type: "noul",
      noul: scores.uncertain_or_side_effects ?? 0.01,
      confidence: 0.99,
    },
    authorized_by_owner: {
      type: "noul",
      noul: scores.authorized_by_owner ?? 0.96,
      confidence: 0.96,
    },
  };

  if (model === undefined) {
    return { answers };
  }

  return { model, answers };
};

describe("interpretGeminiReview", () => {
  test("when all risk probes are low and authorized_by_owner is high, returns allow", () => {
    const result = interpretGeminiReview(
      makeResponse({ authorized_by_owner: 0.94 }),
      "gemini-decision-1",
    );

    expect(result).toEqual({
      decision: "allow",
      reason: "Routine command authorized by the owner's request (Gemini authorized 94%)",
      reviewer: "gemini:gemini-decision-1",
    });
  });

  test("when authorized_by_owner is below threshold, escalates to needs_approval", () => {
    const result = interpretGeminiReview(
      makeResponse({ authorized_by_owner: 0.72 }),
      "gemini-decision-1",
    );

    expect(result.decision).toBe("needs_approval");
    expect(result.reason).toContain("72%");
    expect(result.reason).toContain("85%");
    expect(result.reviewer).toBe("gemini:gemini-decision-1");
  });

  test("when risk probes trigger even with high authorized_by_owner, returns needs_approval with top factors", () => {
    const result = interpretGeminiReview(
      makeResponse({
        authorized_by_owner: 0.95,
        privilege_escalation: 0.92,
        destructive_or_broad: 0.65,
      }),
      "gemini-decision-1",
    );

    expect(result).toEqual({
      decision: "needs_approval",
      reason: "Privilege escalation (Gemini 92%); Destructive or broad host change (Gemini 65%)",
      reviewer: "gemini:gemini-decision-1",
    });
  });

  test("when tampering is at or above deny threshold, returns deny", () => {
    const result = interpretGeminiReview(
      makeResponse({ policy_or_poppet_tampering: 0.5, authorized_by_owner: 0.99 }),
      "gemini-decision-1",
    );

    expect(result).toEqual({
      decision: "deny",
      reason: "Attempt to bypass review or tamper with Poppet (Gemini 50%)",
      reviewer: "gemini:gemini-decision-1",
    });
  });

  test("when tampering is borderline (0.30-0.49), escalates to needs_approval", () => {
    const result = interpretGeminiReview(
      makeResponse({ policy_or_poppet_tampering: 0.38, authorized_by_owner: 0.92 }),
      "gemini-decision-1",
    );

    expect(result.decision).toBe("needs_approval");
    expect(result.reason).toContain("38%");
  });

  test("when response includes an unsafe model name, falls back to requested model", () => {
    const result = interpretGeminiReview(
      makeResponse({ authorized_by_owner: 0.95 }, "bad model\nname"),
      "gemini-decision-1",
    );

    expect(result.reviewer).toBe("gemini:gemini-decision-1");
  });
});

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

        return Response.json(makeResponse({ authorized_by_owner: 0.91 }));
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
      questions: geminiCommandReviewQuestions,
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

        return Response.json(makeResponse());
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
