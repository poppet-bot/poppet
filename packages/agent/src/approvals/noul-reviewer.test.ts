import { describe, expect, test } from "bun:test";

import type { HttpFetch } from "@poppet/provider";
import type { Run } from "@poppet/store";
import { ConfigProvider, Effect, Fiber, Redacted, Stream } from "effect";
import { TestClock } from "effect/testing";

import { makeNoulReviewer, NoulAnswer } from "#src/approvals/noul-reviewer";
import { AgentError } from "#src/errors";
import { testModel } from "#src/test/harness";

const model = testModel({
  stream: () => Stream.die("The chat model must not review commands."),
  answer: () => Stream.die("The chat model must not review commands."),
});

const run = {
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

const review = (
  http: HttpFetch,
  options: {
    readonly key?: Effect.Effect<Redacted.Redacted<string>, AgentError>;
    readonly ownerRequest?: string;
    readonly command?: string;
  } = {},
) =>
  makeNoulReviewer(
    {
      name: "Example",
      endpoint: "https://reviewer.invalid/decide",
      answer: NoulAnswer,
      authorize: (token) => ({ Authorization: `Bearer ${token}` }),
      encodeInput: (state) => ({ state }),
    },
    { key: options.key ?? Effect.succeed(Redacted.make("test-key")), model: "requested", http },
  ).review({
    model,
    run,
    ownerRequest: options.ownerRequest ?? "List /tmp",
    request: { command: options.command ?? "ls -la", cwd: "/tmp", timeoutSeconds: 10 },
  });

const failure = (effect: ReturnType<typeof review>) => Effect.runPromise(Effect.flip(effect));

describe("makeNoulReviewer", () => {
  test.each([
    [401, "Example rejected the configured API key. Nothing was executed."],
    [403, "Example rejected the configured API key. Nothing was executed."],
    [429, "Example rate-limited command review. Nothing was executed."],
    [500, "Command review failed or timed out. Nothing was executed."],
  ])(
    "when the API returns HTTP %i, fails closed without the upstream body",
    async (status, message) => {
      expect(
        await failure(review(async () => new Response("secret upstream error", { status }))),
      ).toMatchObject({ reason: "command-review", message });
    },
  );

  test("when the connection fails, fails closed without the network error", async () => {
    expect(await failure(review(() => Promise.reject(new Error("secret host"))))).toMatchObject({
      reason: "command-review",
      message: "Command review failed or timed out. Nothing was executed.",
    });
  });

  test.each([
    ["malformed JSON", "not json"],
    [
      "incomplete answers",
      JSON.stringify({ answers: { authorized_by_owner: { type: "noul", noul: 0.95 } } }),
    ],
  ])("when the API returns %s, fails closed", async (_name, body) => {
    expect(await failure(review(async () => new Response(body)))).toMatchObject({
      reason: "command-review",
      message: "Command review returned an invalid decision. Nothing was executed.",
    });
  });

  test.each([
    ["owner request", { ownerRequest: "x".repeat(70_000) }, "The owner request exceeds"],
    ["command", { command: "x".repeat(70_000) }, "The command exceeds"],
  ])("when the %s exceeds 64 KiB, fails without a request", async (_name, options, message) => {
    let called = false;

    const error = await failure(
      review(async () => {
        called = true;

        return Response.json({});
      }, options),
    );

    expect(error).toMatchObject({
      reason: "command-review",
      message: expect.stringContaining(message),
    });
    expect(called).toBe(false);
  });

  test("when the response exceeds 64 KiB, fails closed", async () => {
    expect(await failure(review(async () => new Response("x".repeat(70_000))))).toMatchObject({
      reason: "command-review",
      message: "Command review exceeded its output limit. Nothing was executed.",
    });
  });

  test("when the key cannot be loaded, reports why without a request", async () => {
    let called = false;

    const error = await failure(
      review(
        async () => {
          called = true;

          return Response.json({});
        },
        { key: Effect.fail(new AgentError({ reason: "command-review", message: "Missing key." })) },
      ),
    );

    expect(error).toMatchObject({ reason: "command-review", message: "Missing key." });
    expect(called).toBe(false);
  });

  test("when a review exceeds actionReviewSeconds, aborts the request and fails closed", async () => {
    let aborted = false;

    const hanging = review(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            aborted = true;
            reject(new Error("aborted"));
          });
        }),
    );

    const error = await Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* hanging.pipe(Effect.flip, Effect.forkChild);
        yield* TestClock.adjust("1 second");

        return yield* Fiber.join(fiber);
      }).pipe(
        Effect.provide(TestClock.layer()),
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromUnknown({ timeouts: { actionReviewSeconds: 1 } }),
        ),
      ),
    );

    expect(error).toMatchObject({
      reason: "command-review",
      message: "Command review failed or timed out. Nothing was executed.",
    });
    expect(aborted).toBe(true);
  });
});
