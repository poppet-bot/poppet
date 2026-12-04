import { describe, expect, test } from "bun:test";
import { stripVTControlCharacters } from "node:util";

import { OpenTuiPlay, OpenTuiTest } from "@effect/ui-opentui/testing";
import { TextAttributes } from "@opentui/core";
import { WorkerRequestError } from "@poppet/worker";
import { Effect, Layer, Queue, Stream } from "effect";
import { Locator, TestHost } from "effect/ui/testing";

import type { ChatHistoryMessage } from "#src/commands/chat/history";
import {
  ChatTerminalApp,
  ChatTerminalBackend,
  markdownRenderables,
} from "#src/commands/chat/terminal";
import type {
  ChatAppProps,
  ChatTerminalBackendService,
  ChatTurnRequest,
} from "#src/commands/chat/terminal";

interface HarnessOptions {
  readonly props?: Partial<ChatAppProps>;
  readonly loadHistory?: ChatTerminalBackendService["loadHistory"];
  readonly sendTurn?: ChatTerminalBackendService["sendTurn"];
}

const makeHarness = (options: HarnessOptions = {}) => {
  const sessions: Array<string> = [];
  const fatals: Array<{ readonly message: string }> = [];

  const props: ChatAppProps = {
    sessionId: null,
    skill: null,
    color: false,
    supportsMascot: false,
    expression: "happy",
    initialWidth: 60,
    initialHeight: 20,
    ...options.props,
  };

  return Effect.gen(function* () {
    const diagnostics = yield* Queue.unbounded<string>();

    const backendLayer = Layer.succeed(ChatTerminalBackend, {
      loadHistory: options.loadHistory ?? (() => Effect.succeed([])),
      sendTurn: options.sendTurn ?? (() => Effect.void),
      diagnostics: Stream.fromQueue(diagnostics),
      onSession: (id) => {
        sessions.push(id);
      },
      onFatal: (error) => {
        fatals.push(error);
      },
    });

    return {
      props,
      backendLayer,
      sessions,
      fatals,
      emitDiagnostic: (line: string) => Queue.offer(diagnostics, line),
    };
  });
};

describe("ChatTerminalApp", () => {
  test("when streaming a turn, animates thinking and responding, renders Markdown, and keeps user input literal", async () => {
    const turnStarted = Promise.withResolvers<void>();
    const releaseReasoning = Promise.withResolvers<void>();
    const sentReasoning = Promise.withResolvers<void>();
    const releaseFirstChunk = Promise.withResolvers<void>();
    const sentFirstChunk = Promise.withResolvers<void>();
    const releaseSecondChunk = Promise.withResolvers<void>();
    const turnFinished = Promise.withResolvers<void>();

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const harness = yield* makeHarness({
            props: { color: true, supportsMascot: true, initialWidth: 70, initialHeight: 28 },
            sendTurn: (_command, onSession, output) =>
              Effect.gen(function* () {
                yield* onSession("session-1");
                turnStarted.resolve();
                yield* Effect.promise(() => releaseReasoning.promise);
                yield* output.reasoning({ type: "reasoning-delta", text: "Checking details" });
                sentReasoning.resolve();
                yield* Effect.promise(() => releaseFirstChunk.promise);
                yield* output.answer("## Saved answer\n\n```js\nconst value = 1;\n");
                sentFirstChunk.resolve();
                yield* Effect.promise(() => releaseSecondChunk.promise);
                yield* output.answer("```\n\nUse **this command**.");
                turnFinished.resolve();
              }),
          });

          const app = yield* OpenTuiTest.mount(ChatTerminalApp, harness.props, {
            width: 70,
            height: 28,
            renderables: markdownRenderables(true),
          }).pipe(Effect.provide(harness.backendLayer));

          yield* app.typeText("Keep **my input** literal");
          yield* app.pressEnter;
          yield* Effect.promise(() => turnStarted.promise);
          yield* app.settle;

          const thinkingFrame = yield* app.render;
          expect(thinkingFrame).toContain("Session: session-1");
          expect(thinkingFrame).toContain("Keep **my input** literal");
          expect(thinkingFrame).toContain("Thinking");

          releaseReasoning.resolve();
          yield* Effect.promise(() => sentReasoning.promise);
          yield* app.settle;
          const reasoningFrame = yield* app.render;
          expect(reasoningFrame).toContain("Checking details");

          releaseFirstChunk.resolve();
          yield* Effect.promise(() => sentFirstChunk.promise);
          yield* app.settle;
          const streamingFrame = yield* app.render;
          expect(streamingFrame).toContain("Responding");
          expect(streamingFrame).toContain("Saved answer");
          expect(streamingFrame).toContain("const value = 1;");
          expect(streamingFrame).not.toContain("## Saved answer");
          expect(streamingFrame).not.toContain("```js");

          releaseSecondChunk.resolve();
          yield* Effect.promise(() => turnFinished.promise);
          yield* app.settle;
          const doneFrame = yield* app.render;
          expect(doneFrame).toContain("Ready");
          expect(doneFrame).toContain("Use this command.");
          expect(doneFrame).not.toContain("**this command**");
          expect(harness.sessions).toEqual(["session-1"]);
          expect(harness.fatals).toEqual([]);
        }),
      ),
    );
  });

  test.each([true, false] as const)(
    "when rendering Markdown headings and lists with colour=%j, applies distinct heading and list styles only when colour is enabled",
    async (color) => {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const harness = yield* makeHarness({
              props: {
                sessionId: "saved-session",
                color,
                supportsMascot: false,
                initialWidth: 60,
                initialHeight: 24,
              },
              loadHistory: () =>
                Effect.succeed([
                  {
                    role: "assistant",
                    text: '# Colours\n\n## Primary\n\n### Warm\n\n- Red\n\n```go\nfmt.Println("hi")\n```',
                  },
                ]),
            });

            const app = yield* OpenTuiTest.mount(ChatTerminalApp, harness.props, {
              width: 60,
              height: 24,
              renderables: markdownRenderables(color),
            }).pipe(Effect.provide(harness.backendLayer));

            const frame = yield* app.render;
            expect(frame).toContain(" go ");
            expect(frame).toContain('fmt.Println("hi")');
            expect(frame).toContain("╭─ go ─");

            const captured = app.setup.captureSpans();

            const spanFor = (needle: string) =>
              captured.lines
                .flatMap((line) => line.spans)
                .find((span) => span.text.includes(needle));

            const h1 = spanFor("Colours");
            const h2 = spanFor("Primary");
            const h3 = spanFor("Warm");

            const bullet = captured.lines
              .find((line) => line.spans.some((span) => span.text.includes("Red")))
              ?.spans.find((span) => span.text.includes("-"));

            expect(h1).toBeDefined();
            expect(h2).toBeDefined();
            expect(h3).toBeDefined();
            expect(bullet).toBeDefined();

            if (color) {
              expect((h1!.attributes & TextAttributes.BOLD) !== 0).toBe(true);
              expect((h1!.attributes & TextAttributes.UNDERLINE) !== 0).toBe(true);
              expect((h2!.attributes & TextAttributes.BOLD) !== 0).toBe(true);
              expect((h2!.attributes & TextAttributes.UNDERLINE) !== 0).toBe(false);
              expect((h3!.attributes & TextAttributes.BOLD) !== 0).toBe(true);
              expect(h2!.fg.equals(h3!.fg)).toBe(false);
              expect(bullet!.fg.equals(h2!.fg)).toBe(true);
            } else {
              expect(h1!.attributes).toBe(0);
              expect(h2!.attributes).toBe(0);
              expect(h3!.attributes).toBe(0);
            }
          }),
        ),
      );
    },
  );

  test.each(["retry", "resume"] as const)(
    "when a turn fails with queued messages, pauses the queue and /queue %s keeps session, order, and attachments",
    async (action) => {
      const commands: Array<ChatTurnRequest> = [];
      const started = Array.from({ length: 4 }, () => Promise.withResolvers<void>());
      const release = Array.from({ length: 4 }, () => Promise.withResolvers<void>());
      const total = action === "retry" ? 4 : 3;

      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const harness = yield* makeHarness({
              props: { initialWidth: 70, initialHeight: 28 },
              sendTurn: (command, onSession, output) =>
                Effect.gen(function* () {
                  const index = commands.length;
                  commands.push(command);
                  yield* onSession("saved-session");
                  started[index]?.resolve();
                  yield* Effect.promise(() => release[index]?.promise ?? Promise.resolve());

                  if (index === 0) {
                    return yield* Effect.fail(
                      new WorkerRequestError({ message: "Try again later" }),
                    );
                  }

                  yield* output.answer(`Answer ${index}`);
                }),
            });

            const app = yield* OpenTuiTest.mount(ChatTerminalApp, harness.props, {
              width: 70,
              height: 28,
              renderables: markdownRenderables(false),
            }).pipe(Effect.provide(harness.backendLayer));

            yield* app.typeText("/attach first.md");
            yield* app.pressEnter;
            yield* app.typeText("First");
            yield* app.pressEnter;
            yield* Effect.promise(() => started[0]!.promise);

            yield* app.typeText("/attach removed.md");
            yield* app.pressEnter;
            yield* app.typeText("Remove me");
            yield* app.pressEnter;
            yield* app.typeText("/attach second.md");
            yield* app.pressEnter;
            yield* app.typeText("Second");
            yield* app.pressEnter;
            yield* app.typeText("Third");
            yield* app.pressEnter;
            yield* app.typeText("/queue remove 1");
            yield* app.pressEnter;
            yield* app.typeText("/attach draft.md");
            yield* app.pressEnter;
            yield* app.typeText("still drafting");

            const queuedFrame = yield* app.render;
            expect(commands).toHaveLength(1);
            expect(queuedFrame).toContain("1. [1 attached] Second");
            expect(queuedFrame).not.toContain("Remove me");
            expect(queuedFrame).toContain("still drafting");

            release[0]!.resolve();
            yield* app.settle;

            const pausedFrame = yield* app.render;
            expect(commands).toHaveLength(1);
            expect(pausedFrame).toContain("Queue paused");
            expect(pausedFrame).toContain("Try again later");

            yield* app.pressKey("u", { ctrl: true });
            yield* app.typeText(`/queue ${action}`);
            yield* app.pressEnter;

            for (let index = 1; index < total; index++) {
              yield* Effect.promise(() => started[index]!.promise);
              expect(commands).toHaveLength(index + 1);
              release[index]!.resolve();
              yield* app.settle;
            }

            const finalFrame = yield* app.render;
            expect(commands).toEqual([
              { action: "new", text: "First", attachments: ["first.md"] },
              ...(action === "retry"
                ? [
                    {
                      action: "send" as const,
                      id: "saved-session",
                      text: "First",
                      attachments: ["first.md"],
                    },
                  ]
                : []),
              { action: "send", id: "saved-session", text: "Second", attachments: ["second.md"] },
              { action: "send", id: "saved-session", text: "Third" },
            ]);
            expect(finalFrame).not.toContain("Queued");
            expect(finalFrame).toContain("1 attached");
          }),
        ),
      );
    },
  );

  test("when typing Shift+Enter, pasting multiline text, and recalling history, preserves newlines and drafts", async () => {
    const submitted: Array<string> = [];

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const harness = yield* makeHarness({
            props: { initialWidth: 70, initialHeight: 24 },
            sendTurn: (command, onSession, output) =>
              Effect.gen(function* () {
                submitted.push(command.text);
                yield* onSession("session-1");
                yield* output.answer("ok");
              }),
          });

          const app = yield* OpenTuiTest.mount(ChatTerminalApp, harness.props, {
            width: 70,
            height: 24,
            kittyKeyboard: true,
            renderables: markdownRenderables(false),
          }).pipe(Effect.provide(harness.backendLayer));

          yield* Effect.promise(() =>
            app.setup.mockInput.pasteBracketedText("first\r\nsecond\n/exit"),
          );
          yield* app.settle;
          yield* Effect.sync(() => {
            app.setup.mockInput.pressEnter({ shift: true });
          });
          yield* app.settle;
          yield* app.typeText("last");
          yield* app.pressEnter;

          expect(submitted).toEqual(["first\nsecond\n/exit\nlast"]);

          yield* app.typeText("draft");
          yield* app.pressArrow("up");
          expect(yield* app.render).toContain("second");

          yield* app.pressArrow("down");
          yield* app.pressEnter;
          expect(submitted).toEqual(["first\nsecond\n/exit\nlast", "draft"]);
        }),
      ),
    );
  });

  test("when resuming a session with history, loads messages and scrolls with PageUp and PageDown", async () => {
    const history: ReadonlyArray<ChatHistoryMessage> = Array.from({ length: 30 }, (_, index) => ({
      role: "user" as const,
      text: `Earlier message ${index}`,
    }));

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const harness = yield* makeHarness({
            props: { sessionId: "saved-session", initialWidth: 60, initialHeight: 18 },
            loadHistory: () => Effect.succeed(history),
          });

          const app = yield* OpenTuiTest.mount(ChatTerminalApp, harness.props, {
            width: 60,
            height: 18,
            renderables: markdownRenderables(false),
          }).pipe(Effect.provide(harness.backendLayer));

          const initial = yield* app.render;
          expect(initial).toContain("Earlier message 29");
          expect(initial).toContain("Ready");
          expect(initial).not.toContain("Thinking");

          yield* app.pressKey("\u001b[5~");
          const scrolledUp = yield* app.render;
          expect(scrolledUp).not.toContain("Earlier message 29");

          yield* app.pressKey("\u001b[6~");
          const scrolledDown = yield* app.render;
          expect(scrolledDown).toContain("Earlier message 29");
        }),
      ),
    );
  });

  test("when welcome renders with mascot support enabled or disabled, adapts to width and omits mascot under NO_COLOR or 16 colours", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const happyHarness = yield* makeHarness({
            props: {
              color: true,
              supportsMascot: true,
              expression: "happy",
              initialWidth: 70,
              initialHeight: 20,
            },
          });

          const noMascotHarness = yield* makeHarness({
            props: {
              color: false,
              supportsMascot: false,
              expression: "happy",
              initialWidth: 70,
              initialHeight: 20,
            },
          });

          const happy = yield* OpenTuiTest.mount(ChatTerminalApp, happyHarness.props, {
            width: 70,
            height: 20,
            renderables: markdownRenderables(true),
          }).pipe(Effect.provide(happyHarness.backendLayer));

          const plain = yield* OpenTuiTest.mount(ChatTerminalApp, noMascotHarness.props, {
            width: 70,
            height: 20,
            renderables: markdownRenderables(false),
          }).pipe(Effect.provide(noMascotHarness.backendLayer));

          const wideFrame = yield* happy.render;
          expect(wideFrame).toContain("/attach <path> adds a file");
          expect(wideFrame).toContain("▀");

          const plainFrame = yield* plain.render;
          expect(plainFrame).toContain("/attach <path> adds a file");
          expect(plainFrame).not.toContain("▀");

          yield* happy.resize(20, 14);
          const narrowFrame = yield* happy.render;
          expect(narrowFrame).not.toContain("▀");

          yield* happy.resize(8, 5);
          expect(yield* happy.render).toContain("Resize");
        }),
      ),
    );
  });

  test("when diagnostics and control sequences arrive, displays neutral info safely and keeps errors distinct", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const harness = yield* makeHarness({
            props: { color: true, supportsMascot: false, initialWidth: 70, initialHeight: 22 },
            sendTurn: (_command, onSession, output) =>
              Effect.gen(function* () {
                yield* onSession("session-1");
                yield* output.answer("Safe\u001b[2J text\u001b]0;bad title\u0007");
              }),
          });

          const app = yield* OpenTuiTest.mount(ChatTerminalApp, harness.props, {
            width: 70,
            height: 22,
            renderables: markdownRenderables(true),
          }).pipe(Effect.provide(harness.backendLayer));

          yield* harness.emitDiagnostic("Optional session naming failed");
          yield* app.typeText("Hello");
          yield* app.pressEnter;
          yield* app.settle;

          const frame = yield* app.render;
          expect(frame).toContain("Optional session naming failed");
          expect(frame).toContain("Safe text");
          expect(frame).not.toContain("bad title");
        }),
      ),
    );
  });

  test("when Ctrl-D is pressed in the FFI-free play harness, ignores it with a draft and quits when empty and idle", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const harness = yield* makeHarness();

          const play = yield* OpenTuiPlay.make(ChatTerminalApp, harness.props).pipe(
            Effect.provide(Layer.merge(TestHost.layer(), harness.backendLayer)),
          );

          yield* play.type("draft");
          yield* play.expect(Locator.tag("textarea")).toHaveValue("draft");
          yield* play.pressKey("d", { ctrl: true });
          yield* play.expectIgnored();
          expect(play.root.model()?.draft).toBe("draft");

          yield* play.fire(Locator.tag("textarea"), "input", { value: "" });
          yield* play.pressKey("d", { ctrl: true });
          expect(play.root.model()?.draft).toBe("");
        }),
      ),
    );
  });
});

describe("runChatTerminal", () => {
  test.each(["cancel", "exit", "eof", "empty"] as const)(
    "when a real terminal closes after %s, restores alternate screen and prints the resume summary",
    async (mode) => {
      let transcript = "";
      let submitted = false;
      let cancelled = false;
      const finished = Promise.withResolvers<void>();

      const child = Bun.spawn(
        [
          process.execPath,
          "--eval",
          `
import { Effect } from "effect";
import { runChatTerminal } from "./terminal.ts";
let interrupted = false;
await Effect.runPromise(
  runChatTerminal({
    sessionId: ${JSON.stringify(mode === "empty" ? undefined : "saved-session")},
    loadHistory: () => Effect.succeed([]),
    send: (_command, onSession, output) =>
      Effect.gen(function* () {
        yield* onSession("saved-session");
        yield* output.answer("STREAMING");
        yield* Effect.never.pipe(
          Effect.onInterrupt(() =>
            Effect.sync(() => {
              interrupted = true;
            }),
          ),
        );
      }),
  }),
);
console.log("RESULT " + JSON.stringify({ interrupted, raw: process.stdin.isRaw }));
`,
        ],
        {
          cwd: import.meta.dirname,
          env: { PATH: process.env.PATH ?? "", TERM: "xterm-256color", NO_COLOR: "1" },
          terminal: {
            cols: 60,
            rows: 20,
            data(terminal, data) {
              transcript += new TextDecoder().decode(data);

              if (!submitted && transcript.includes("/attach <path>")) {
                submitted = true;
                terminal.write(
                  {
                    exit: "/exit\r",
                    eof: "\u0004",
                    empty: "\u0004",
                    cancel: "Hello\r",
                  }[mode],
                );
              }

              if (!cancelled && transcript.includes("STREAMING")) {
                cancelled = true;
                terminal.resize(40, 12);
                terminal.write("\u0003");
              }
            },
            exit: () => finished.resolve(),
          },
        },
      );

      try {
        const [code] = await Effect.runPromise(
          Effect.promise(() => Promise.all([child.exited, finished.promise])).pipe(
            Effect.timeout("8 seconds"),
          ),
        );

        expect(code).toBe(0);

        const plainTranscript = stripVTControlCharacters(transcript);

        expect(JSON.parse(plainTranscript.match(/RESULT (\{.*\})/)?.[1] ?? "null")).toEqual({
          interrupted: mode === "cancel",
          raw: false,
        });
        expect(transcript).toContain("\u001b[?1049l");

        const parts = transcript.split("\u001b[?1049l");
        const scrollback = stripVTControlCharacters(parts.at(-1) ?? "");

        if (mode === "empty") {
          expect(scrollback).toContain("No session was created.");
          expect(scrollback).not.toContain("Resume this session");
        } else {
          expect(scrollback).toContain("poppet chat saved-session");
        }
      } catch (error) {
        process.stderr.write(`${transcript}\n`);
        throw error;
      } finally {
        child.kill("SIGKILL");
        child.terminal?.close();
        await child.exited;
      }
    },
  );
});
