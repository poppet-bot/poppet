import { afterEach, describe, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createClient } from "@poppet/api/client";
import { GatewayAdapter } from "@poppet/gateway";
import type { GatewayRegistration, IncomingMessage } from "@poppet/gateway";
import { ConfigProvider, Console, Effect, Fiber, Layer, Queue, Stream } from "effect";

import { run as runShippedCLI } from "#src/cli";
import { providers as shippedProviders } from "#src/providers";
import { createFakeLauncher, FAKE_SCRIPT_ENV } from "#src/test/fake-launcher";

import { waitForCondition } from "../../../../tools/testing/wait-for-condition";

const directories: Array<string> = [];

const tempDir = async (prefix: string) => {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  directories.push(dir);

  return dir;
};

afterEach(async () => {
  await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const freePort = async () => {
  const probe = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response("ok"),
  });

  const port = probe.port!;
  await probe.stop(true);

  return port;
};

const quietConsole = (captured: Array<string>): Console.Console => ({
  ...console,
  log: (...values) => {
    captured.push(values.join(" "));
  },
  error: (...values) => {
    captured.push(values.join(" "));
  },
});

const localFetch = (input: string, init: RequestInit) =>
  fetch(input, { ...init, redirect: "error" });

describe("createFakeLauncher", () => {
  test("when running a CLI conversation with a scripted fake provider, returns the scripted reply and persists turns", async () => {
    const dir = await tempDir("poppet-e2e-cli-");
    const scriptPath = join(dir, "script.json");
    await writeFile(
      scriptPath,
      JSON.stringify({
        name: "cli-e2e",
        turns: [{ text: "Hello from the scripted CLI provider." }, { text: "CLI Greeting" }],
      }),
    );

    const streamed: Array<string> = [];
    const logs: Array<string> = [];

    const launcher = await Effect.runPromise(
      createFakeLauncher({
        scriptPath,
        dataDirectory: dir,
        write: (text) =>
          Effect.sync(() => {
            streamed.push(text);
          }),
      }),
    );

    await Effect.runPromise(
      launcher
        .run(["chat", "new", "Ping from CLI"])
        .pipe(Effect.provideService(Console.Console, quietConsole(logs))),
    );

    expect(streamed.join("")).toContain("Hello from the scripted CLI provider.");
    expect(launcher.fake.requests[0]!.messages.at(-1)).toMatchObject({
      role: "user",
      text: "Ping from CLI",
    });

    const listOutput: Array<string> = [];
    await Effect.runPromise(
      launcher
        .run(["chat", "sessions", "--json"])
        .pipe(Effect.provideService(Console.Console, quietConsole(listOutput))),
    );

    const sessions = JSON.parse(listOutput.join("\n"));

    expect(sessions).toHaveLength(1);
    expect(sessions[0].provider).toBe("fake");

    const showOutput: Array<string> = [];
    await Effect.runPromise(
      launcher
        .run(["chat", "show", sessions[0].id, "--json"])
        .pipe(Effect.provideService(Console.Console, quietConsole(showOutput))),
    );

    const shown = JSON.parse(showOutput.join("\n"));

    expect(
      shown.messages.map(
        (entry: { readonly message: { readonly role: string } }) => entry.message.role,
      ),
    ).toEqual(["user", "assistant"]);
    expect(shown.messages[1].message).toMatchObject({
      role: "assistant",
      output: [{ type: "text", text: "Hello from the scripted CLI provider." }],
    });
  });

  test("when submitting a web chat message to the worker, returns the scripted reply and persists turns", async () => {
    const dir = await tempDir("poppet-e2e-web-");
    const scriptPath = join(dir, "script.json");
    await writeFile(
      scriptPath,
      JSON.stringify({
        name: "web-e2e",
        turns: [{ text: "Hello from the scripted web chat worker." }],
      }),
    );

    const port = await freePort();
    const accessKey = "e2e-web-access-key";
    const accessKeyHash = createHash("sha256").update(accessKey).digest("hex");

    await writeFile(
      join(dir, "web.json"),
      JSON.stringify({
        origin: `http://127.0.0.1:${port}`,
        hostname: "127.0.0.1",
        port,
        accessKeyHash,
      }),
      { mode: 0o600 },
    );

    const launcher = await Effect.runPromise(
      createFakeLauncher({ scriptPath, dataDirectory: dir, gateways: [] }),
    );

    const tokenLogs: Array<string> = [];
    await Effect.runPromise(
      launcher
        .run(["api", "token", "create", "e2e-client", "--json"])
        .pipe(Effect.provideService(Console.Console, quietConsole(tokenLogs))),
    );
    const createdToken = JSON.parse(tokenLogs.join("\n"));

    const client = createClient({
      baseUrl: `http://127.0.0.1:${port}`,
      token: createdToken.token,
      fetch: localFetch,
    });

    const workerLogs: Array<string> = [];

    const sessionId = await Effect.runPromise(
      Effect.gen(function* () {
        const worker = yield* launcher
          .run(["worker", "run"])
          .pipe(Effect.provideService(Console.Console, quietConsole(workerLogs)), Effect.forkChild);

        yield* waitForCondition(
          "web chat listener ready",
          Effect.tryPromise(() => client.sessions()).pipe(
            Effect.as(true),
            Effect.catch(() => Effect.succeed(false)),
          ),
        );

        const receipt = yield* Effect.tryPromise(() =>
          client.submit({
            id: randomUUID(),
            sessionId: null,
            text: "Hello from web chat",
          }),
        );

        expect(receipt.sessionId).not.toBeNull();
        const sid = receipt.sessionId;

        yield* waitForCondition(
          "web chat run completed",
          Effect.tryPromise(() => client.snapshot(sid)).pipe(
            Effect.map((snapshot) => snapshot.active === null && snapshot.messages.length >= 2),
            Effect.catch(() => Effect.succeed(false)),
          ),
        );

        const snapshot = yield* Effect.tryPromise(() => client.snapshot(sid));
        expect(snapshot.messages.at(-1)?.text).toBe("Hello from the scripted web chat worker.");

        yield* Fiber.interrupt(worker);

        return sid;
      }),
    );

    const showLogs: Array<string> = [];
    await Effect.runPromise(
      launcher
        .run(["chat", "show", sessionId, "--json"])
        .pipe(Effect.provideService(Console.Console, quietConsole(showLogs))),
    );

    const shown = JSON.parse(showLogs.join("\n"));

    expect(shown.messages[0].message).toMatchObject({ role: "user", text: "Hello from web chat" });
    expect(shown.messages[1].message).toMatchObject({
      role: "assistant",
      output: [{ type: "text", text: "Hello from the scripted web chat worker." }],
    });
  });

  test("when a local gateway fixture delivers a message to the worker, returns the scripted reply and persists turns", async () => {
    const dir = await tempDir("poppet-e2e-gateway-");
    const scriptPath = join(dir, "script.json");
    await writeFile(
      scriptPath,
      JSON.stringify({
        name: "gateway-e2e",
        turns: [{ text: "Hello from the scripted gateway worker." }],
      }),
    );

    const incoming = await Effect.runPromise(Queue.unbounded<IncomingMessage>());
    const sent: Array<{ readonly destination: string; readonly text: string }> = [];

    const localGateway: GatewayRegistration = {
      id: "local-e2e",
      name: "Local E2E",
      setupHelp: "Test-only in-memory gateway.",
      setup: () => Effect.succeed("Configured."),
      load: Effect.succeed(
        Layer.succeed(GatewayAdapter, {
          id: "local-e2e",
          accountId: Effect.succeed("bot-e2e"),
          policy: { ownerId: "owner-1", scopeId: "scope-1" },
          messages: Stream.fromQueue(incoming),
          checkAccess: () => Effect.void,
          destination: () => Effect.succeed("home-1"),
          typing: () => Effect.void,
          mark: () => Effect.void,
          send: (destination, text) =>
            Effect.sync(() => {
              sent.push({ destination, text });

              return `msg-${sent.length}`;
            }),
          status: Effect.succeed({ connected: true }),
          textLimit: 2000,
          naming: {
            sanitize: (title) => title,
            changes: Stream.never,
            conversation: (input) =>
              Effect.succeed({
                id: input.conversationId ?? `thread-${input.messageId}`,
                managedName: null,
              }),
            current: () => Effect.succeed("thread-e2e"),
            rename: () => Effect.succeed(null),
          },
        }),
      ),
    };

    const launcher = await Effect.runPromise(
      createFakeLauncher({ scriptPath, dataDirectory: dir, gateways: [localGateway] }),
    );

    const workerLogs: Array<string> = [];
    await Effect.runPromise(
      Effect.gen(function* () {
        const worker = yield* launcher
          .run(["worker", "run"])
          .pipe(Effect.provideService(Console.Console, quietConsole(workerLogs)), Effect.forkChild);

        Queue.offerUnsafe(incoming, {
          messageId: "gw-msg-1",
          scopeId: "scope-1",
          parentId: "home-1",
          conversationId: "thread-e2e",
          senderId: "owner-1",
          text: "Hello from local gateway",
          mentioned: true,
        });

        yield* waitForCondition(
          "gateway reply delivered",
          Effect.sync(() => sent.length > 0),
        );

        yield* Fiber.interrupt(worker);
      }),
    );

    expect(sent).toEqual([
      { destination: "thread-e2e", text: "Hello from the scripted gateway worker." },
    ]);

    const listLogs: Array<string> = [];
    await Effect.runPromise(
      launcher
        .run(["chat", "sessions", "--json"])
        .pipe(Effect.provideService(Console.Console, quietConsole(listLogs))),
    );
    const sessions = JSON.parse(listLogs.join("\n"));
    expect(sessions).toHaveLength(1);

    const showLogs: Array<string> = [];
    await Effect.runPromise(
      launcher
        .run(["chat", "show", sessions[0].id, "--json"])
        .pipe(Effect.provideService(Console.Console, quietConsole(showLogs))),
    );

    const shown = JSON.parse(showLogs.join("\n"));

    expect(shown.messages[0].message).toMatchObject({
      role: "user",
      text: "Hello from local gateway",
    });
    expect(shown.messages[1].message).toMatchObject({
      role: "assistant",
      output: [{ type: "text", text: "Hello from the scripted gateway worker." }],
    });
  });

  test("when the shipped CLI runs, excludes fake from providers and rejects saved fake config or launcher env vars", async () => {
    expect(shippedProviders.map((provider) => provider.id)).not.toContain("fake");

    const dir = await tempDir("poppet-shipped-isolation-");
    const scriptPath = join(dir, "script.json");
    await writeFile(scriptPath, JSON.stringify({ turns: [{ text: "Should never run" }] }));
    await writeFile(
      join(dir, "config.json"),
      JSON.stringify({ provider: "fake", model: "fake-model" }),
    );

    const env = ConfigProvider.fromEnv({
      env: { POPPET_DATA_DIR: dir, [FAKE_SCRIPT_ENV]: scriptPath },
      preserveEmptyStrings: true,
    });

    const statusError = await Effect.runPromise(
      runShippedCLI(["provider", "status", "fake"]).pipe(
        Effect.provideService(ConfigProvider.ConfigProvider, env),
        Effect.provideService(Console.Console, quietConsole([])),
        Effect.flip,
      ),
    );

    expect(statusError.message).toContain("Choose a registered provider");

    const chatError = await Effect.runPromise(
      runShippedCLI(["chat", "new", "Hello"]).pipe(
        Effect.provideService(ConfigProvider.ConfigProvider, env),
        Effect.provideService(Console.Console, quietConsole([])),
        Effect.flip,
      ),
    );

    expect(chatError.message).toContain("Choose a registered provider");
  });

  test("when the fake script is missing or invalid, reports the error before processing a conversation", async () => {
    const dir = await tempDir("poppet-e2e-invalid-");

    const missing = await Effect.runPromise(
      createFakeLauncher({ scriptPath: undefined, dataDirectory: dir }).pipe(Effect.flip),
    );

    expect(missing.message).toContain("Missing fake script path");

    const missingFile = await Effect.runPromise(
      createFakeLauncher({ scriptPath: join(dir, "nope.json"), dataDirectory: dir }).pipe(
        Effect.flip,
      ),
    );

    expect(missingFile.message).toContain("Cannot read fake script");

    const badPath = join(dir, "bad.json");
    await writeFile(badPath, "{ not valid json");

    const badJson = await Effect.runPromise(
      createFakeLauncher({ scriptPath: badPath, dataDirectory: dir }).pipe(Effect.flip),
    );

    expect(badJson.message).toContain("not valid JSON");
  });
});
