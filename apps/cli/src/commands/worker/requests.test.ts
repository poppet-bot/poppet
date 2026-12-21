import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Agent, ChatSettings, defaultPolicy, SkillsLive } from "@poppet/agent";
import type { ChatEvent, SendOptions } from "@poppet/agent";
import { ListsLive } from "@poppet/lists";
import { MCP } from "@poppet/mcp";
import { LocalMemoryLive } from "@poppet/memory";
import { Store, StoreLive } from "@poppet/store";
import type { Approval, Run } from "@poppet/store";
import { WorkerRequests } from "@poppet/worker";
import { Deferred, Effect, Layer, Schema, Stream } from "effect";

import { MessagingWorker } from "#src/commands/gateway/gateways";
import { WorkerRequestsLive } from "#src/commands/worker/requests";

import { testAppConfig } from "../../../../../tools/testing/app-config";

const workerLayer = (directory: string, agent: Agent["Service"]) => {
  const config = testAppConfig(directory);

  const store = StoreLive.pipe(Layer.provideMerge(config));

  return Layer.mergeAll(
    store,
    WorkerRequestsLive.pipe(
      Layer.provide([
        config,
        store,
        ListsLive.pipe(Layer.provide(store)),
        LocalMemoryLive.pipe(Layer.provide(store)),
        SkillsLive.pipe(Layer.provide(config)),
        Layer.succeed(ChatSettings, defaultPolicy),
        Layer.succeed(MCP, {
          status: Effect.succeed([]),
          snapshot: () => Effect.succeed([]),
          tools: () => Effect.succeed([]),
        }),
        Layer.succeed(Agent, agent),
      ]),
    ),
  );
};

const runCommand = (command: Schema.Json) =>
  Effect.gen(function* () {
    const requests = yield* WorkerRequests;

    const response = yield* requests.handle(
      new Request("http://localhost/v1/commands", { method: "POST" }),
      { kind: "chat", command },
    );

    const body = yield* Effect.promise(() => response.text());

    return body
      .trim()
      .split("\n")
      .map((line) => Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json))(line));
  });

describe("WorkerRequestsLive", () => {
  test("when a terminal chat run waits for approval, reports it and resumes it with the terminal requester", async () => {
    const directory = await mkdtemp(join(tmpdir(), "poppet-worker-requests-"));
    const sent: Array<SendOptions["approvalRequester"]> = [];
    const resumed: Array<{ runId: string; requester: SendOptions["approvalRequester"] }> = [];
    let waiting: { readonly run: Run; readonly approval: Approval } | null = null;

    const layer = workerLayer(directory, {
      send: (_sessionId, _text, options) =>
        Stream.suspend((): Stream.Stream<ChatEvent> => {
          sent.push(options?.approvalRequester);

          return waiting === null || options?.approvalRequester === undefined
            ? Stream.make({ type: "text-delta", text: "Refused" })
            : Stream.make({ type: "waiting", ...waiting });
        }),
      resume: (runId, options) =>
        Stream.suspend((): Stream.Stream<ChatEvent> => {
          resumed.push({ runId, requester: options?.approvalRequester });

          return Stream.make({ type: "text-delta", text: "Ran it" });
        }),
      nameSession: () => Effect.void,
    });

    try {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const store = yield* Store;
            const session = yield* store.createSession("test-provider", "test-model");
            const run = yield* store.queueRun(session.id, [{ role: "user", text: "Clean" }]);

            const approval: Approval = {
              id: "approval-1",
              runId: run.id,
              callId: "bash-1",
              kind: "bash",
              request: { kind: "bash", command: "rm -rf build", reason: "Deletes files" },
              requester: { surface: "cli" },
              expiresAt: 5000,
              digest: "digest",
              state: "pending",
              createdAt: 1000,
              decidedAt: null,
              decidedBy: null,
            };

            waiting = { run, approval };

            const plain = yield* runCommand({ action: "send", id: session.id, text: "Clean" });
            expect(plain.at(-1)).toEqual({ type: "done" });
            expect(sent[0]).toBeUndefined();

            const parked = yield* runCommand({
              action: "send",
              id: session.id,
              text: "Clean",
              approvals: true,
            });

            expect(sent[1]).toEqual({ surface: "cli" });
            expect(parked.at(-1)).toEqual({
              type: "done",
              parked: {
                id: "approval-1",
                runId: run.id,
                kind: "bash",
                summary: "rm -rf build",
                expiresAt: 5000,
              },
            });

            const continued = yield* runCommand({ action: "resume", runId: run.id });
            expect(resumed).toEqual([{ runId: run.id, requester: { surface: "cli" } }]);
            expect(continued).toContainEqual({ type: "stdout", text: "Ran it" });
            expect(continued.at(-1)).toEqual({ type: "done" });
          }),
        ).pipe(Effect.provide(layer)),
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("when a reminder names a malformed destination, rejects it before asking a gateway", async () => {
    const directory = await mkdtemp(join(tmpdir(), "poppet-worker-requests-"));

    const layer = workerLayer(directory, {
      send: () => Stream.die("Unexpected inference"),
      resume: () => Stream.die("Unexpected resume"),
      nameSession: () => Effect.void,
    });

    try {
      const response = await Effect.runPromise(
        Effect.scoped(
          WorkerRequests.use((requests) =>
            requests.handle(new Request("http://localhost/v1/queries", { method: "POST" }), {
              kind: "lists",
              command: { action: "remind", itemId: 1, at: "2099-06-01", delivery: "discord:" },
            }),
          ),
        ).pipe(
          Effect.provideService(MessagingWorker, {
            resolveDestination: () => Effect.die("Unexpected destination lookup"),
            homeDestination: Effect.succeed(null),
            run: Effect.never,
            status: Effect.succeed({}),
          }),
          Effect.provide(layer),
        ),
      );

      expect(await response.text()).toContain("Use --to <gateway>");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("when a client disconnects before pulling the response stream, closes the command scope immediately", async () => {
    const directory = await mkdtemp(join(tmpdir(), "poppet-worker-requests-"));
    const started = Deferred.makeUnsafe<void>();
    const interrupted = Deferred.makeUnsafe<void>();

    const layer = workerLayer(directory, {
      resume: () => Stream.die("Unexpected resume"),
      send: () =>
        Stream.fromEffect(
          Deferred.succeed(started, undefined).pipe(
            Effect.andThen(Effect.never),
            Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined).pipe(Effect.asVoid)),
          ),
        ),
      nameSession: () => Effect.void,
    });

    try {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const requests = yield* WorkerRequests;
            const controller = new AbortController();

            const response = yield* requests.handle(
              new Request("http://localhost/v1/commands", {
                method: "POST",
                signal: controller.signal,
              }),
              {
                kind: "chat",
                command: {
                  action: "new",
                  text: "Hello",
                  provider: "test-provider",
                  model: "test-model",
                },
                streamReasoning: true,
              },
            );

            expect(response.status).toBe(200);
            yield* Deferred.await(started).pipe(Effect.timeout("2 seconds"));
            controller.abort();
            yield* Deferred.await(interrupted).pipe(Effect.timeout("2 seconds"));
          }),
        ).pipe(Effect.provide(layer)),
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
