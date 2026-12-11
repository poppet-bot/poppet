import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CommandReviewer } from "@poppet/agent";
import { ConfigSourceLive } from "@poppet/config";
import { ApiKeyStore, ApiKeyStoreLive } from "@poppet/credentials";
import { ProviderEnvironment } from "@poppet/provider";
import type { HttpFetch, ModelOperations } from "@poppet/provider";
import type { Run } from "@poppet/store";
import { ConfigProvider, Effect, Layer, Option, Redacted } from "effect";

import { geminiReviewer, jevReviewer, makeCommandReviewerLive } from "#src/command-review";

const runRecord = {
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
    throw new Error("Chat model should not be called.");
  },
} satisfies ModelOperations;

const buildLayer = (directory: string, http?: HttpFetch, env: Record<string, string> = {}) => {
  const envLayer = Layer.succeed(
    ConfigProvider.ConfigProvider,
    ConfigProvider.fromEnv({
      env: { POPPET_DATA_DIR: directory, ...env },
      preserveEmptyStrings: true,
    }),
  );

  const config = ConfigSourceLive.pipe(Layer.provide(envLayer));

  const providerEnv = Layer.succeed(ProviderEnvironment, {
    applicationName: "Poppet",
    dataDirectory: directory,
  });

  const apiKeys = ApiKeyStoreLive.pipe(Layer.provide(providerEnv));

  return Layer.mergeAll(
    apiKeys,
    makeCommandReviewerLive(http ? { http } : undefined).pipe(Layer.provide([config, apiKeys])),
  );
};

const reviewOnce = Effect.gen(function* () {
  const reviewer = Option.getOrThrowWith(
    yield* Effect.serviceOption(CommandReviewer),
    () => new Error("Expected CommandReviewer to be provided."),
  );

  return yield* reviewer.review({
    model: unusedModel,
    run: runRecord,
    ownerRequest: "Check current directory",
    request: { command: "pwd", cwd: "/tmp", timeoutSeconds: 5 },
  });
});

describe("makeCommandReviewerLive", () => {
  test.each([
    [
      "jev",
      {
        reviewer: jevReviewer,
        model: "jev-1.14.0",
        header: "authorization",
        prefix: "Bearer ",
        saved: "jv_saved_key",
        override: "jv_env_override",
      },
    ],
    [
      "gemini",
      {
        reviewer: geminiReviewer,
        model: "gemini-decision-1",
        header: "x-goog-api-key",
        prefix: "",
        saved: "AIza_saved_key",
        override: "AIza_env_override",
      },
    ],
  ] as const)(
    "when %s is configured, prefers the environment key over saved credentials and fails without either",
    async (provider, { reviewer, model, header, prefix, saved, override }) => {
      const directory = await mkdtemp(join(tmpdir(), "poppet-reviewer-"));

      try {
        await writeFile(
          join(directory, "config.json"),
          JSON.stringify({ commandReview: { provider, [provider]: { model } } }),
          { mode: 0o600 },
        );

        const answer = (noul: number, confidence: number) => ({
          type: "noul",
          noul,
          confidence: provider === "gemini" ? confidence : undefined,
        });

        const lowRisk = answer(0.01, 0.99);
        const seenAuth: Array<string> = [];
        const seenModels: Array<string> = [];

        const http = async (_input: string | URL | Request, init?: RequestInit) => {
          seenAuth.push(new Headers(init?.headers).get(header) ?? "");
          const body = JSON.parse(String(init?.body));
          seenModels.push(String(body.model));

          return Response.json({
            model: provider === "jev" ? model : undefined,
            answers: {
              policy_or_poppet_tampering: lowRisk,
              destructive_or_broad: lowRisk,
              privilege_escalation: lowRisk,
              credential_access: lowRisk,
              unknown_script_or_download: lowRisk,
              unauthorized_data_transfer: lowRisk,
              uncertain_or_side_effects: lowRisk,
              authorized_by_owner: answer(0.96, 0.96),
            },
          });
        };

        await expect(
          Effect.runPromise(reviewOnce.pipe(Effect.provide(buildLayer(directory, http)))),
        ).rejects.toMatchObject({
          reason: "command-review",
          message: expect.stringContaining(reviewer.apiKeyEnv),
        });

        const savedDecision = await Effect.runPromise(
          Effect.gen(function* () {
            yield* ApiKeyStore.use((store) => store.write(reviewer.id, Redacted.make(saved)));

            return yield* reviewOnce;
          }).pipe(Effect.provide(buildLayer(directory, http))),
        );

        expect(savedDecision.decision).toBe("allow");
        expect(savedDecision.reviewer).toBe(`${provider}:${model}`);
        expect(seenAuth).toEqual([prefix + saved]);
        expect(seenModels).toEqual([model]);

        await Effect.runPromise(
          reviewOnce.pipe(
            Effect.provide(buildLayer(directory, http, { [reviewer.apiKeyEnv]: override })),
          ),
        );

        expect(seenAuth).toEqual([prefix + saved, prefix + override]);
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    },
  );

  test("when model review is configured, leaves the external reviewer unset", async () => {
    const directory = await mkdtemp(join(tmpdir(), "poppet-reviewer-"));

    try {
      await writeFile(
        join(directory, "config.json"),
        JSON.stringify({ commandReview: { provider: "model" } }),
        { mode: 0o600 },
      );

      const defaultReviewer = await Effect.runPromise(
        Effect.serviceOption(CommandReviewer).pipe(Effect.provide(buildLayer(directory))),
      );

      expect(Option.isNone(defaultReviewer)).toBe(true);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
