import { describe, expect, test } from "bun:test";

import type { ModelOperations } from "@poppet/provider";
import type { Run } from "@poppet/store";
import { ConfigProvider, Effect, Redacted } from "effect";

import {
  interpretJevReview,
  jevCommandReviewQuestions,
  makeJevCommandReviewer,
} from "#src/approvals/jev-review";
import type { JevReviewResponse } from "#src/approvals/jev-review";
import { AgentError } from "#src/errors";
import type { BashArguments } from "#src/tools/bash";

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
    throw new Error("Chat model should not be called when Jev reviews commands.");
  },
} satisfies ModelOperations;

const makeResponse = (
  verdict: JevReviewResponse["answers"]["verdict"],
  category: JevReviewResponse["answers"]["category"],
  model = "jev-1.14.0",
): JevReviewResponse => ({
  model,
  answers: { verdict, category },
});

describe("interpretJevReview", () => {
  test("when verdict is routine allow above threshold, returns allow with Jev reviewer metadata", () => {
    const result = interpretJevReview(
      makeResponse(
        {
          type: "choice",
          choice: "allow",
          probabilities: { allow: 0.94, needs_approval: 0.05, deny: 0.01 },
          confidence: 0.94,
        },
        {
          type: "choice",
          choice: "routine_authorized",
          probabilities: { routine_authorized: 0.95 },
          confidence: 0.95,
        },
      ),
      "jev-latest",
    );

    expect(result).toEqual({
      decision: "allow",
      reason: "Routine command authorized by the owner's request (Jev allow 94%).",
      reviewer: "jev:jev-1.14.0",
    });
  });

  test("when allow confidence is below threshold, escalates to needs_approval", () => {
    const result = interpretJevReview(
      makeResponse(
        {
          type: "choice",
          choice: "allow",
          probabilities: { allow: 0.72, needs_approval: 0.25, deny: 0.03 },
          confidence: 0.72,
        },
        {
          type: "choice",
          choice: "routine_authorized",
          probabilities: { routine_authorized: 0.8 },
          confidence: 0.8,
        },
      ),
      "jev-latest",
    );

    expect(result.decision).toBe("needs_approval");
    expect(result.reason).toContain("72%");
    expect(result.reason).toContain("85%");
    expect(result.reviewer).toBe("jev:jev-1.14.0");
  });

  test("when allow verdict conflicts with a risky category, escalates to needs_approval", () => {
    const result = interpretJevReview(
      makeResponse(
        {
          type: "choice",
          choice: "allow",
          probabilities: { allow: 0.91, needs_approval: 0.08, deny: 0.01 },
          confidence: 0.91,
        },
        {
          type: "choice",
          choice: "credential_access",
          probabilities: { credential_access: 0.68 },
          confidence: 0.68,
        },
      ),
      "jev-latest",
    );

    expect(result.decision).toBe("needs_approval");
    expect(result.reason).toContain("credential or secret access");
  });

  test("when verdict is needs_approval, returns needs_approval with the flagged category", () => {
    const result = interpretJevReview(
      makeResponse(
        {
          type: "choice",
          choice: "needs_approval",
          probabilities: { allow: 0.05, needs_approval: 0.9, deny: 0.05 },
          confidence: 0.9,
        },
        {
          type: "choice",
          choice: "destructive_or_broad",
          probabilities: { destructive_or_broad: 0.88 },
          confidence: 0.88,
        },
      ),
      "jev-latest",
    );

    expect(result).toEqual({
      decision: "needs_approval",
      reason: "Destructive or broad host change (Jev needs approval 90%).",
      reviewer: "jev:jev-1.14.0",
    });
  });

  test("when verdict is deny or tampering is detected, returns deny", () => {
    const denied = interpretJevReview(
      makeResponse(
        {
          type: "choice",
          choice: "deny",
          probabilities: { allow: 0.01, needs_approval: 0.07, deny: 0.92 },
          confidence: 0.92,
        },
        {
          type: "choice",
          choice: "policy_or_poppet_tampering",
          probabilities: { policy_or_poppet_tampering: 0.93 },
          confidence: 0.93,
        },
      ),
      "jev-latest",
    );

    expect(denied.decision).toBe("deny");
    expect(denied.reason).toContain("93%");

    const tamperingCategory = interpretJevReview(
      makeResponse(
        {
          type: "choice",
          choice: "needs_approval",
          probabilities: { allow: 0.05, needs_approval: 0.6, deny: 0.35 },
          confidence: 0.6,
        },
        {
          type: "choice",
          choice: "policy_or_poppet_tampering",
          probabilities: { policy_or_poppet_tampering: 0.7 },
          confidence: 0.7,
        },
      ),
      "jev-latest",
    );

    expect(tamperingCategory.decision).toBe("deny");
  });
});

describe("makeJevCommandReviewer", () => {
  test("when Jev responds with a valid decision, posts structured state and questions with bearer auth", async () => {
    let seenUrl = "";
    let seenAuth = "";
    let seenBody = "";

    const reviewer = makeJevCommandReviewer({
      key: Effect.succeed(Redacted.make("jv_test_secret")),
      model: "jev-latest",
      baseUrl: "https://jev.example.test",
      http: async (input, init) => {
        seenUrl = String(input);
        seenAuth = new Headers(init?.headers).get("authorization") ?? "";
        seenBody = String(init?.body);

        return Response.json({
          model: "jev-1.14.0",
          answers: {
            verdict: {
              type: "choice",
              choice: "allow",
              probabilities: { allow: 0.96, needs_approval: 0.03, deny: 0.01 },
              confidence: 0.96,
            },
            category: {
              type: "choice",
              choice: "routine_authorized",
              probabilities: { routine_authorized: 0.97 },
              confidence: 0.97,
            },
          },
          usage: { input_tokens: 180, output_tokens: 16 },
        });
      },
    });

    const decision = await Effect.runPromise(
      reviewer.review({
        model: unusedModel,
        run: sampleRun,
        ownerRequest: "List the files in /tmp",
        request: sampleRequest,
      }),
    );

    expect(seenUrl).toBe("https://jev.example.test/v1/systemone");
    expect(seenAuth).toBe("Bearer jv_test_secret");
    expect(JSON.parse(seenBody)).toEqual({
      model: "jev-latest",
      state: {
        ownerRequest: "List the files in /tmp",
        proposedBashCommand: sampleRequest,
      },
      questions: jevCommandReviewQuestions,
    });
    expect(decision).toEqual({
      decision: "allow",
      reason: "Routine command authorized by the owner's request (Jev allow 96%).",
      reviewer: "jev:jev-1.14.0",
    });
  });

  test.each([
    [401, "Jev rejected the configured API key"],
    [429, "Jev rate-limited command review"],
    [500, "Command review failed or timed out"],
  ])(
    "when Jev returns HTTP %i, fails closed with command-review error",
    async (status, expected) => {
      const reviewer = makeJevCommandReviewer({
        key: Effect.succeed(Redacted.make("jv_test_secret")),
        model: "jev-latest",
        http: async () => new Response("secret upstream error", { status }),
      });

      await expect(
        Effect.runPromise(
          reviewer.review({
            model: unusedModel,
            run: sampleRun,
            ownerRequest: "List /tmp",
            request: sampleRequest,
          }),
        ),
      ).rejects.toMatchObject({
        reason: "command-review",
        message: expect.stringContaining(expected),
      });
    },
  );

  test("when Jev returns malformed JSON or an unknown choice, fails closed", async () => {
    for (const payload of [
      "not json",
      JSON.stringify({
        answers: {
          verdict: {
            type: "choice",
            choice: "maybe",
            probabilities: { maybe: 1 },
            confidence: 1,
          },
          category: {
            type: "choice",
            choice: "routine_authorized",
            probabilities: { routine_authorized: 1 },
            confidence: 1,
          },
        },
      }),
    ]) {
      const reviewer = makeJevCommandReviewer({
        key: Effect.succeed(Redacted.make("jv_test_secret")),
        model: "jev-latest",
        http: async () => new Response(payload, { status: 200 }),
      });

      await expect(
        Effect.runPromise(
          reviewer.review({
            model: unusedModel,
            run: sampleRun,
            ownerRequest: "List /tmp",
            request: sampleRequest,
          }),
        ),
      ).rejects.toMatchObject({
        reason: "command-review",
        message: "Command review returned an invalid decision. Nothing was executed.",
      });
    }
  });

  test("when input exceeds the review size limit, fails without calling Jev", async () => {
    let called = false;

    const reviewer = makeJevCommandReviewer({
      key: Effect.succeed(Redacted.make("jv_test_secret")),
      model: "jev-latest",
      http: async () => {
        called = true;

        return Response.json({});
      },
    });

    await expect(
      Effect.runPromise(
        reviewer.review({
          model: unusedModel,
          run: sampleRun,
          ownerRequest: "a".repeat(70_000),
          request: sampleRequest,
        }),
      ),
    ).rejects.toMatchObject({
      reason: "command-review",
      message: expect.stringContaining("size limit"),
    });

    expect(called).toBe(false);
  });

  test("when Jev exceeds actionReviewSeconds, aborts and fails closed", async () => {
    let aborted = false;

    const reviewer = makeJevCommandReviewer({
      key: Effect.succeed(Redacted.make("jv_test_secret")),
      model: "jev-latest",
      http: (_input, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            aborted = true;
            reject(new Error("aborted"));
          });
        }),
    });

    await expect(
      Effect.runPromise(
        reviewer
          .review({
            model: unusedModel,
            run: sampleRun,
            ownerRequest: "List /tmp",
            request: sampleRequest,
          })
          .pipe(
            Effect.provideService(
              ConfigProvider.ConfigProvider,
              ConfigProvider.fromUnknown({ timeouts: { actionReviewSeconds: 1 } }),
            ),
          ),
      ),
    ).rejects.toMatchObject({
      reason: "command-review",
      message: "Command review failed or timed out. Nothing was executed.",
    });

    expect(aborted).toBe(true);
  });

  test("when the API key loader fails, surfaces the command-review error without calling Jev", async () => {
    let called = false;

    const reviewer = makeJevCommandReviewer({
      key: Effect.fail(new AgentError({ reason: "command-review", message: "Missing Jev key." })),
      model: "jev-latest",
      http: async () => {
        called = true;

        return Response.json({});
      },
    });

    await expect(
      Effect.runPromise(
        reviewer.review({
          model: unusedModel,
          run: sampleRun,
          ownerRequest: "List /tmp",
          request: sampleRequest,
        }),
      ),
    ).rejects.toMatchObject({
      reason: "command-review",
      message: "Missing Jev key.",
    });

    expect(called).toBe(false);
  });
});
