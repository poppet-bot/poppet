import { describe, expect, test } from "bun:test";

import { AgentError, commandReviewQuestions } from "@poppet/agent";
import type { BashArguments } from "@poppet/agent";
import type { ModelOperations } from "@poppet/provider";
import type { Run } from "@poppet/store";
import { ConfigProvider, Effect, Fiber, Redacted } from "effect";
import { TestClock } from "effect/testing";

import { makeJevCommandReviewer } from "#src/jev-review";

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

const lowRisk = { type: "noul", noul: 0.01 };

const answers = {
  policy_or_poppet_tampering: lowRisk,
  destructive_or_broad: lowRisk,
  privilege_escalation: lowRisk,
  credential_access: lowRisk,
  unknown_script_or_download: lowRisk,
  unauthorized_data_transfer: lowRisk,
  uncertain_or_side_effects: lowRisk,
  authorized_by_owner: { type: "noul", noul: 0.96 },
};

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
          model: "jev-1.14.0",
          answers,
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
      questions: commandReviewQuestions,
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
