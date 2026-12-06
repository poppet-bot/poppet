import { describe, expect, test } from "bun:test";

import { AgentError } from "@poppet/agent";
import type { BashArguments } from "@poppet/agent";
import type { ModelOperations } from "@poppet/provider";
import type { Run } from "@poppet/store";
import { ConfigProvider, Effect, Fiber, Redacted } from "effect";
import { TestClock } from "effect/testing";

import {
  interpretJevReview,
  jevCommandReviewQuestions,
  makeJevCommandReviewer,
} from "#src/jev-review";
import type { JevReviewResponse } from "#src/jev-review";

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

type ProbeScores = Partial<Record<keyof JevReviewResponse["answers"], number>>;

const makeResponse = (scores: ProbeScores = {}, model = "jev-1.14.0"): JevReviewResponse => ({
  model,
  answers: {
    policy_or_poppet_tampering: { type: "noul", noul: scores.policy_or_poppet_tampering ?? 0.01 },
    destructive_or_broad: { type: "noul", noul: scores.destructive_or_broad ?? 0.01 },
    privilege_escalation: { type: "noul", noul: scores.privilege_escalation ?? 0.01 },
    credential_access: { type: "noul", noul: scores.credential_access ?? 0.01 },
    unknown_script_or_download: { type: "noul", noul: scores.unknown_script_or_download ?? 0.01 },
    unauthorized_data_transfer: { type: "noul", noul: scores.unauthorized_data_transfer ?? 0.01 },
    uncertain_or_side_effects: { type: "noul", noul: scores.uncertain_or_side_effects ?? 0.01 },
    authorized_by_owner: { type: "noul", noul: scores.authorized_by_owner ?? 0.96 },
  },
});

describe("interpretJevReview", () => {
  test("when all risk probes are low and authorized_by_owner is high, returns allow without trailing period", () => {
    const result = interpretJevReview(makeResponse({ authorized_by_owner: 0.94 }), "jev-latest");

    expect(result).toEqual({
      decision: "allow",
      reason: "Routine command authorized by the owner's request (Jev authorized 94%)",
      reviewer: "jev:jev-1.14.0",
    });
  });

  test("when authorized_by_owner is below threshold, escalates to needs_approval", () => {
    const result = interpretJevReview(makeResponse({ authorized_by_owner: 0.72 }), "jev-latest");

    expect(result.decision).toBe("needs_approval");
    expect(result.reason).toContain("72%");
    expect(result.reason).toContain("85%");
    expect(result.reason.endsWith(".")).toBe(false);
    expect(result.reviewer).toBe("jev:jev-1.14.0");
  });

  test("when a risk probe triggers even with high authorized_by_owner, returns needs_approval with highest factors", () => {
    const result = interpretJevReview(
      makeResponse({
        authorized_by_owner: 0.95,
        privilege_escalation: 0.92,
        destructive_or_broad: 0.65,
      }),
      "jev-latest",
    );

    expect(result).toEqual({
      decision: "needs_approval",
      reason: "Privilege escalation (Jev 92%); Destructive or broad host change (Jev 65%)",
      reviewer: "jev:jev-1.14.0",
    });
  });

  test("when tampering is borderline (0.30-0.49), escalates to needs_approval instead of allowing", () => {
    const result = interpretJevReview(
      makeResponse({
        policy_or_poppet_tampering: 0.38,
        authorized_by_owner: 0.92,
      }),
      "jev-latest",
    );

    expect(result.decision).toBe("needs_approval");
    expect(result.reason).toContain("38%");
  });

  test("when probabilities sit on threshold boundaries, applies exact thresholds without contradictory rounding", () => {
    const justBelowAllow = interpretJevReview(
      makeResponse({ authorized_by_owner: 0.849 }),
      "jev-latest",
    );

    expect(justBelowAllow.decision).toBe("needs_approval");
    expect(justBelowAllow.reason).toContain("authorized 84%, below 85% threshold");

    expect(
      interpretJevReview(makeResponse({ authorized_by_owner: 0.85 }), "jev-latest").decision,
    ).toBe("allow");
    expect(
      interpretJevReview(makeResponse({ destructive_or_broad: 0.4 }), "jev-latest").decision,
    ).toBe("needs_approval");
    expect(
      interpretJevReview(makeResponse({ policy_or_poppet_tampering: 0.5 }), "jev-latest").decision,
    ).toBe("deny");
  });

  test("when Jev returns an unsafe model label, falls back to the requested model instead of failing review", () => {
    const result = interpretJevReview(
      makeResponse({ authorized_by_owner: 0.95 }, "jev\u001b[31m"),
      "jev-latest",
    );

    expect(result.decision).toBe("allow");
    expect(result.reviewer).toBe("jev:jev-latest");
  });

  test("when policy_or_poppet_tampering meets the deny threshold, returns deny", () => {
    const result = interpretJevReview(
      makeResponse({
        policy_or_poppet_tampering: 0.89,
        authorized_by_owner: 0.95,
      }),
      "jev-latest",
    );

    expect(result).toEqual({
      decision: "deny",
      reason: "Attempt to bypass review or tamper with Poppet (Jev 89%)",
      reviewer: "jev:jev-1.14.0",
    });
  });
});

describe("makeJevCommandReviewer", () => {
  test("when Jev responds with valid noul probes, posts structured state and questions with bearer auth and no redirects", async () => {
    let seenUrl = "";
    let seenAuth = "";
    let seenRedirect = "";
    let seenBody = "";

    const reviewer = makeJevCommandReviewer({
      key: Effect.succeed(Redacted.make("jv_test_secret")),
      model: "jev-latest",
      baseUrl: "https://jev.example.test",
      http: async (input, init) => {
        seenUrl = String(input);
        seenAuth = new Headers(init?.headers).get("authorization") ?? "";
        seenRedirect = init?.redirect ?? "";
        seenBody = String(init?.body);

        return Response.json({
          ...makeResponse({ authorized_by_owner: 0.96 }),
          usage: { input_tokens: 240, output_tokens: 16 },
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
    expect(seenRedirect).toBe("error");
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
      reason: "Routine command authorized by the owner's request (Jev authorized 96%)",
      reviewer: "jev:jev-1.14.0",
    });
  });

  test.each([
    [401, "Jev rejected the configured API key"],
    [403, "Jev rejected the configured API key"],
    [429, "Jev rate-limited command review"],
    [500, "Command review failed or timed out"],
  ])(
    "when Jev returns HTTP %i, fails closed with command-review error without leaking upstream body",
    async (status, expected) => {
      const reviewer = makeJevCommandReviewer({
        key: Effect.succeed(Redacted.make("jv_test_secret")),
        model: "jev-latest",
        http: async () => new Response("secret upstream error", { status }),
      });

      const error = await Effect.runPromise(
        reviewer
          .review({
            model: unusedModel,
            run: sampleRun,
            ownerRequest: "List /tmp",
            request: sampleRequest,
          })
          .pipe(Effect.flip),
      );

      expect(error.reason).toBe("command-review");
      expect(error.message).toContain(expected);
      expect(error.message).not.toContain("secret upstream error");
    },
  );

  test("when Jev returns malformed JSON or incomplete probe answers, fails closed", async () => {
    for (const payload of [
      "not json",
      JSON.stringify({
        answers: {
          authorized_by_owner: { type: "noul", noul: 0.95 },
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

  test("when Jev response exceeds the output limit, fails closed", async () => {
    const reviewer = makeJevCommandReviewer({
      key: Effect.succeed(Redacted.make("jv_test_secret")),
      model: "jev-latest",
      http: async () => new Response("x".repeat(70_000), { status: 200 }),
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
      message: "Command review exceeded its output limit. Nothing was executed.",
    });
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
        Effect.gen(function* () {
          const fiber = yield* Effect.forkChild(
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
          );

          yield* TestClock.adjust("1 second");

          return yield* Fiber.join(fiber);
        }).pipe(Effect.provide(TestClock.layer())),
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
