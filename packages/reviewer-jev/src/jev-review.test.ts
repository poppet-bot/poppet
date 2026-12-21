import { describe, expect, test } from "bun:test";

import { commandReviewQuestions } from "@poppet/agent";
import type { BashArguments } from "@poppet/agent";
import type { ModelOperations } from "@poppet/provider";
import type { Run } from "@poppet/store";
import { Effect, Redacted } from "effect";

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
});
