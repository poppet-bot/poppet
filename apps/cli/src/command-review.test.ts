import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CommandReviewer } from "@poppet/agent";
import { ConfigSourceLive } from "@poppet/config";
import { ApiKeyStore, ApiKeyStoreLive } from "@poppet/credentials";
import { ProviderEnvironment } from "@poppet/provider";
import type { ModelOperations } from "@poppet/provider";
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

describe("makeCommandReviewerLive", () => {
  test("when Jev is configured, uses POPPET_JEV_API_KEY over saved credentials and fails when unset", async () => {
    const directory = await mkdtemp(join(tmpdir(), "poppet-jev-reviewer-"));

    try {
      await writeFile(
        join(directory, "config.json"),
        JSON.stringify({ commandReview: { provider: "jev", jev: { model: "jev-1.14.0" } } }),
        { mode: 0o600 },
      );

      const seenAuth: Array<string> = [];
      const seenModels: Array<string> = [];

      const http = async (_input: string | URL | Request, init?: RequestInit) => {
        seenAuth.push(new Headers(init?.headers).get("authorization") ?? "");
        const body = JSON.parse(String(init?.body));
        seenModels.push(String(body.model));

        return Response.json({
          model: "jev-1.14.0",
          answers: {
            policy_or_poppet_tampering: { type: "noul", noul: 0.01 },
            destructive_or_broad: { type: "noul", noul: 0.01 },
            privilege_escalation: { type: "noul", noul: 0.01 },
            credential_access: { type: "noul", noul: 0.01 },
            unknown_script_or_download: { type: "noul", noul: 0.01 },
            unauthorized_data_transfer: { type: "noul", noul: 0.01 },
            uncertain_or_side_effects: { type: "noul", noul: 0.01 },
            authorized_by_owner: { type: "noul", noul: 0.96 },
          },
        });
      };

      const buildLayer = (env: Record<string, string>) => {
        const envLayer = Layer.succeed(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromEnv({ env, preserveEmptyStrings: true }),
        );

        const config = ConfigSourceLive.pipe(Layer.provide(envLayer));

        const providerEnv = Layer.succeed(ProviderEnvironment, {
          applicationName: "Poppet",
          dataDirectory: directory,
        });

        const apiKeys = ApiKeyStoreLive.pipe(Layer.provide(providerEnv));

        return Layer.mergeAll(
          apiKeys,
          makeCommandReviewerLive({ http }).pipe(Layer.provide([config, apiKeys])),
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

      await expect(
        Effect.runPromise(
          reviewOnce.pipe(Effect.provide(buildLayer({ POPPET_DATA_DIR: directory }))),
        ),
      ).rejects.toMatchObject({
        reason: "command-review",
        message: expect.stringContaining(jevReviewer.apiKeyEnv),
      });

      const savedDecision = await Effect.runPromise(
        Effect.gen(function* () {
          yield* ApiKeyStore.use((store) =>
            store.write(jevReviewer.id, Redacted.make("jv_saved_key")),
          );

          return yield* reviewOnce;
        }).pipe(Effect.provide(buildLayer({ POPPET_DATA_DIR: directory }))),
      );

      expect(savedDecision.decision).toBe("allow");
      expect(savedDecision.reviewer).toBe("jev:jev-1.14.0");
      expect(seenAuth).toEqual(["Bearer jv_saved_key"]);
      expect(seenModels).toEqual(["jev-1.14.0"]);

      await Effect.runPromise(
        reviewOnce.pipe(
          Effect.provide(
            buildLayer({ POPPET_DATA_DIR: directory, [jevReviewer.apiKeyEnv]: "jv_env_override" }),
          ),
        ),
      );

      expect(seenAuth).toEqual(["Bearer jv_saved_key", "Bearer jv_env_override"]);

      await writeFile(
        join(directory, "config.json"),
        JSON.stringify({ commandReview: { provider: "model" } }),
        { mode: 0o600 },
      );

      const defaultReviewer = await Effect.runPromise(
        Effect.serviceOption(CommandReviewer).pipe(
          Effect.provide(buildLayer({ POPPET_DATA_DIR: directory })),
        ),
      );

      expect(Option.isNone(defaultReviewer)).toBe(true);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("when Gemini is configured, uses POPPET_GEMINI_API_KEY over saved credentials and fails when unset", async () => {
    const directory = await mkdtemp(join(tmpdir(), "poppet-gemini-reviewer-"));

    try {
      await writeFile(
        join(directory, "config.json"),
        JSON.stringify({
          commandReview: { provider: "gemini", gemini: { model: "gemini-decision-1" } },
        }),
        { mode: 0o600 },
      );

      const seenKeys: Array<string> = [];
      const seenModels: Array<string> = [];

      const http = async (_input: string | URL | Request, init?: RequestInit) => {
        seenKeys.push(new Headers(init?.headers).get("x-goog-api-key") ?? "");
        const body = JSON.parse(String(init?.body));
        seenModels.push(String(body.model));

        return Response.json({
          answers: {
            policy_or_poppet_tampering: { type: "noul", noul: 0.01, confidence: 0.99 },
            destructive_or_broad: { type: "noul", noul: 0.01, confidence: 0.99 },
            privilege_escalation: { type: "noul", noul: 0.01, confidence: 0.99 },
            credential_access: { type: "noul", noul: 0.01, confidence: 0.99 },
            unknown_script_or_download: { type: "noul", noul: 0.01, confidence: 0.99 },
            unauthorized_data_transfer: { type: "noul", noul: 0.01, confidence: 0.99 },
            uncertain_or_side_effects: { type: "noul", noul: 0.01, confidence: 0.99 },
            authorized_by_owner: { type: "noul", noul: 0.96, confidence: 0.96 },
          },
        });
      };

      const buildLayer = (env: Record<string, string>) => {
        const envLayer = Layer.succeed(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromEnv({ env, preserveEmptyStrings: true }),
        );

        const config = ConfigSourceLive.pipe(Layer.provide(envLayer));

        const providerEnv = Layer.succeed(ProviderEnvironment, {
          applicationName: "Poppet",
          dataDirectory: directory,
        });

        const apiKeys = ApiKeyStoreLive.pipe(Layer.provide(providerEnv));

        return Layer.mergeAll(
          apiKeys,
          makeCommandReviewerLive({ http }).pipe(Layer.provide([config, apiKeys])),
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

      await expect(
        Effect.runPromise(
          reviewOnce.pipe(Effect.provide(buildLayer({ POPPET_DATA_DIR: directory }))),
        ),
      ).rejects.toMatchObject({
        reason: "command-review",
        message: expect.stringContaining(geminiReviewer.apiKeyEnv),
      });

      const savedDecision = await Effect.runPromise(
        Effect.gen(function* () {
          yield* ApiKeyStore.use((store) =>
            store.write(geminiReviewer.id, Redacted.make("AIza_saved_key")),
          );

          return yield* reviewOnce;
        }).pipe(Effect.provide(buildLayer({ POPPET_DATA_DIR: directory }))),
      );

      expect(savedDecision.decision).toBe("allow");
      expect(savedDecision.reviewer).toBe("gemini:gemini-decision-1");
      expect(seenKeys).toEqual(["AIza_saved_key"]);
      expect(seenModels).toEqual(["gemini-decision-1"]);

      await Effect.runPromise(
        reviewOnce.pipe(
          Effect.provide(
            buildLayer({
              POPPET_DATA_DIR: directory,
              [geminiReviewer.apiKeyEnv]: "AIza_env_override",
            }),
          ),
        ),
      );

      expect(seenKeys).toEqual(["AIza_saved_key", "AIza_env_override"]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
