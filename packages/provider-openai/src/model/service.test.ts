import { describe, expect, test } from "bun:test";
import { stat } from "node:fs/promises";
import { join } from "node:path";

import { completeModel, ProviderError, userAgent } from "@poppet/provider";
import type { HttpFetch } from "@poppet/provider";
import { Effect, Redacted } from "effect";

import { ChatGPTAuth } from "#src/auth/service";
import { chatGPTError } from "#src/connection";
import { makeChatGPTModel, makeChatGPTProvider } from "#src/model/service";
import { createHarness, login, status, verify } from "#src/test/fixtures/chatgpt";

const catalogFixture = () => {
  const state = { token: "first-token", connected: true, reads: 0, fail: false, malformed: false };

  const http: HttpFetch = async () => {
    state.reads++;

    return state.fail
      ? Response.json({ error: { code: "unavailable" } }, { status: 503 })
      : Response.json(
          state.malformed
            ? {}
            : {
                models: [
                  { slug: "test-model", display_name: "Test", visibility: "list" },
                  { slug: "hidden-model", display_name: "Hidden", visibility: "hide" },
                ],
              },
        );
  };

  const auth: ChatGPTAuth["Service"] = {
    accessToken: Effect.suspend(() =>
      !state.connected
        ? Effect.fail(chatGPTError("authentication", "Sign in again."))
        : Effect.succeed(Redacted.make(state.token)),
    ),
    login: () => Effect.die("Unexpected login"),
    status: Effect.die("Unexpected status"),
    signOut: () => Effect.die("Unexpected sign-out"),
    recordVerification: () => Effect.die("Unexpected verification"),
  };

  return { state, http, auth };
};

describe("makeChatGPTModel", () => {
  test("when listing or resolving models, filters hidden entries and checks authentication on cached hits", async () => {
    const { state, http, auth } = catalogFixture();

    await Effect.runPromise(
      Effect.gen(function* () {
        const model = yield* makeChatGPTModel(http);
        yield* model.resolve("test-model");
        expect(yield* model.models).toEqual([
          { slug: "test-model", display_name: "Test", visibility: "list" },
        ]);
        expect(yield* model.resolve("hidden-model").pipe(Effect.isFailure)).toBe(true);
        state.connected = false;
        expect(yield* model.resolve("test-model").pipe(Effect.isFailure)).toBe(true);
      }).pipe(Effect.provideService(ChatGPTAuth, auth)),
    );
  });
});

describe("ChatGPTModel", () => {
  test("when terminal responses omit streamed items, retains completed items in output order", async () => {
    const harness = await createHarness();

    try {
      await harness.run(login);
      harness.controls.streamMode = "empty_terminal";
      expect(await harness.run(verify)).toBe("test-model");
      expect(harness.catalogReads()).toBe(1);
      expect(harness.requests).toHaveLength(2);
      expect(harness.requests[1]?.input.slice(1, 3)).toMatchObject([
        { type: "reasoning", id: "reason-1", encrypted_content: "test-reasoning-state" },
        { type: "function_call", call_id: "call-1", namespace: "poppet_verification" },
      ]);
      expect((await harness.saved()).verification?.model).toBe("test-model");
    } finally {
      await harness.close();
    }
  });
  test("when sign-in succeeds, protects credentials and verifies a namespaced tool round trip", async () => {
    const harness = await createHarness();

    try {
      expect((await harness.run(login)).planUsage).toBe(true);
      expect(await harness.run(verify)).toBe("test-model");
      expect(harness.requests).toHaveLength(2);
      expect(harness.requests.every((request) => !request.store && request.stream)).toBe(true);
      expect(harness.requests[0]?.tools[0]?.type).toBe("namespace");
      expect(
        harness.requests[1]?.input.some((item) => "type" in item && item.type === "reasoning"),
      ).toBe(true);
      expect(
        harness.requests[1]?.input.some(
          (item) =>
            "type" in item && item.type === "function_call_output" && item.call_id === "call-1",
        ),
      ).toBe(true);
      expect(harness.bearerHeaders.every((value) => value === "Bearer test-access-1")).toBe(true);
      expect((await harness.saved()).verification?.model).toBe("test-model");
      expect((await stat(join(harness.directory, "auth"))).mode & 0o777).toBe(0o700);
      expect((await stat(join(harness.directory, "auth/connection.json"))).mode & 0o777).toBe(
        0o600,
      );
      expect(await Bun.file(join(harness.directory, "auth/owner.lock")).exists()).toBe(false);
      expect(JSON.stringify(await harness.run(status))).not.toContain("test-access");
    } finally {
      await harness.close();
    }
  });
  test.each(["truncated", "failed", "incomplete", "wrong_tool", "wrong_token"] as const)(
    "when model responses are %s, records no successful verification",
    async (mode) => {
      const harness = await createHarness();

      try {
        await harness.run(login);
        harness.controls.streamMode = mode;

        const failure = await harness.run(
          verify.pipe(Effect.match({ onSuccess: () => null, onFailure: (error) => error })),
        );

        expect(failure).toBeInstanceOf(ProviderError);
        expect((await harness.saved()).verification).toBeNull();

        if (mode === "failed") {
          expect(failure).toMatchObject({
            reason: "quota",
            code: "subscription_sharing_usage_limit_exceeded",
          });
        }
      } finally {
        await harness.close();
      }
    },
  );
});

const modalityCatalog: HttpFetch = async (_url, init) => {
  expect(new Headers(init?.headers).get("user-agent")).toBe(userAgent);

  return Response.json({
    models: [
      {
        slug: "vision-model",
        display_name: "Vision",
        visibility: "list",
        input_modalities: ["text", "image"],
      },
      {
        slug: "text-model",
        display_name: "Text",
        visibility: "list",
        input_modalities: ["text"],
      },
      { slug: "unlisted-model", display_name: "Unlisted", visibility: "list" },
    ],
  });
};

describe("makeChatGPTProvider", () => {
  test("when listing models, sends Poppet's user agent and reports supported image input", async () => {
    const auth: ChatGPTAuth["Service"] = {
      accessToken: Effect.succeed(Redacted.make("test-token")),
      login: () => Effect.die("Login must not run."),
      status: Effect.die("Status must not run."),
      signOut: () => Effect.die("Sign-out must not run."),
      recordVerification: () => Effect.die("Verification must not be recorded."),
    };

    const models = await Effect.runPromise(
      Effect.gen(function* () {
        return yield* makeChatGPTProvider(yield* makeChatGPTModel(modalityCatalog)).models;
      }).pipe(Effect.provideService(ChatGPTAuth, auth)),
    );

    expect(models.map((model) => [model.id, model.capabilities.images])).toEqual([
      ["vision-model", true],
      ["text-model", false],
      ["unlisted-model", false],
    ]);
  });

  test.each([
    ["subscription_sharing_invalid_user", "authentication"],
    ["subscription_sharing_user_not_eligible", "permission"],
    ["subscription_sharing_usage_limit_exceeded", "quota"],
    ["subscription_sharing_usage_unavailable", "temporary"],
  ] as const)(
    "when inference fails with %s, classifies it without retrying or exposing server details",
    async (code, reason) => {
      let inferenceRequests = 0;

      const http: HttpFetch = async (input) => {
        const url = input instanceof Request ? input.url : input.toString();

        if (url.endsWith("/models")) {
          return Response.json({
            models: [{ slug: "test-model", display_name: "Test model", visibility: "list" }],
          });
        }

        inferenceRequests++;

        return Response.json(
          { error: { code, message: "secret-server-message" } },
          { status: 400, headers: { "x-request-id": "req_subscription" } },
        );
      };

      const auth: ChatGPTAuth["Service"] = {
        accessToken: Effect.succeed(Redacted.make("test-token")),
        login: () => Effect.die("Login must not run."),
        status: Effect.die("Status must not run."),
        signOut: () => Effect.die("Sign-out must not run."),
        recordVerification: () => Effect.die("Verification must not be recorded."),
      };

      const failure = await Effect.runPromise(
        Effect.gen(function* () {
          const provider = makeChatGPTProvider(yield* makeChatGPTModel(http));
          const model = yield* provider.resolve("test-model");

          return yield* completeModel(model, {
            sessionId: "subscription-test",
            instructions: "",
            messages: [{ role: "user", text: "Test" }],
            tools: [],
            settings: {},
          }).pipe(Effect.match({ onSuccess: () => null, onFailure: (error) => error }));
        }).pipe(Effect.provideService(ChatGPTAuth, auth)),
      );

      expect(failure).toMatchObject({
        provider: "openai-chatgpt",
        reason,
        code,
        status: 400,
        requestId: "req_subscription",
      });
      expect(JSON.stringify(failure)).not.toContain("secret-server-message");
      expect(inferenceRequests).toBe(1);
    },
  );
});
