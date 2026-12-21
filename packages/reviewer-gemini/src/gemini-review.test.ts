import { describe, expect, test } from "bun:test";

import { commandReviewQuestions } from "@poppet/agent";
import type { BashArguments } from "@poppet/agent";
import type { ModelOperations } from "@poppet/provider";
import type { Run } from "@poppet/store";
import { Effect, Redacted } from "effect";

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

  test("when Gemini returns a confidence outside 0 to 1, fails closed", async () => {
    const reviewer = makeGeminiCommandReviewer({
      key: Effect.succeed(Redacted.make("AIza-test-key")),
      model: "gemini-decision-1",
      http: async () =>
        Response.json({
          answers: { ...answers, credential_access: { ...lowRisk, confidence: 1.1 } },
        }),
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

    expect(error).toMatchObject({
      reason: "command-review",
      message: "Command review returned an invalid decision. Nothing was executed.",
    });
  });
});
