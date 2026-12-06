import { describe, expect, test } from "bun:test";
import { stripVTControlCharacters } from "node:util";

import { OpenTui } from "@effect/ui-opentui";
import { OpenTuiPlay, OpenTuiTest, TestOpenTuiEvents } from "@effect/ui-opentui/testing";
import { TextAttributes } from "@opentui/core";
import { createTestRenderer } from "@opentui/core/testing";
import { AgentError } from "@poppet/agent";
import { WorkerRequestError } from "@poppet/worker";
import { Effect, Layer, Predicate, Queue, Stream } from "effect";
import { Locator, TestHost } from "effect/ui/testing";

import type { ApprovalDecision, ParkedApproval } from "#src/commands/chat/approval";
import type { ChatHistoryMessage } from "#src/commands/chat/history";
import type { PathEntry } from "#src/commands/chat/paths";
import { ChatTerminalApp } from "#src/commands/chat/terminal";
import { ChatTerminalBackend } from "#src/commands/chat/tui/backend";
import type { ChatTerminalBackendService, ChatTurnRequest } from "#src/commands/chat/tui/backend";
import { markdownRenderables } from "#src/commands/chat/tui/markdown";
import type { ChatAppProps } from "#src/commands/chat/tui/state";

import { waitForCondition } from "../../../../../tools/testing/wait-for-condition";

interface HarnessOptions {
  readonly props?: Partial<ChatAppProps>;
  readonly skills?: ReadonlyArray<string>;
  readonly listPathEntries?: (directory: string) => Effect.Effect<ReadonlyArray<PathEntry>>;
  readonly loadHistory?: (
    sessionId: string,
  ) => Effect.Effect<ReadonlyArray<ChatHistoryMessage>, { readonly message: string }>;
  readonly waitingApproval?: ParkedApproval;
  readonly sendTurn?: (
    ...args: Parameters<ChatTerminalBackendService["sendTurn"]>
  ) => Effect.Effect<ParkedApproval | null | void, { readonly message: string }>;
  readonly decide?: ChatTerminalBackendService["decide"];
}

const waitingApproval: ParkedApproval = {
  id: "approval-1",
  runId: "run-1",
  kind: "bash",
  summary: "rm -rf build",
  expiresAt: 5000,
};

const makeHarness = (options: HarnessOptions = {}) => {
  const sessions: Array<string> = [];
  const fatals: Array<{ readonly message: string }> = [];

  const props: ChatAppProps = {
    sessionId: null,
    skill: null,
    color: false,
    richColor: false,
    expression: "happy",
    initialWidth: 60,
    initialHeight: 20,
    ...options.props,
  };

  return Effect.gen(function* () {
    const diagnostics = yield* Queue.unbounded<string>();

    const backendLayer = Layer.succeed(ChatTerminalBackend, {
      listSkills: Effect.succeed(options.skills ?? []),
      listPathEntries: options.listPathEntries ?? (() => Effect.succeed([])),
      loadHistory: (sessionId) =>
        (options.loadHistory?.(sessionId) ?? Effect.succeed([])).pipe(
          Effect.map((messages) => ({ messages, approval: options.waitingApproval ?? null })),
        ),
      sendTurn: (...args) =>
        (options.sendTurn?.(...args) ?? Effect.void).pipe(Effect.map((parked) => parked ?? null)),
      decide: options.decide ?? (() => Effect.succeed("Approved.")),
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

describe.concurrent("ChatTerminalApp", () => {
  test("when completing a skill in the middle of a draft, keeps the suffix and continues typing at the mention", async () => {
    const submitted: Array<string> = [];

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const harness = yield* makeHarness({
            skills: ["peer-review", "review", "revise"],
            sendTurn: (command, onSession) => {
              submitted.push(command.action === "resume" ? "" : command.text);

              return onSession("session-1");
            },
          });

          const app = yield* OpenTuiTest.mount(ChatTerminalApp, harness.props, {
            width: 60,
            height: 20,
            kittyKeyboard: true,
          }).pipe(Effect.provide(harness.backendLayer));

          yield* Effect.promise(() => app.setup.mockInput.pasteBracketedText("📝 Use $revi later"));
          yield* app.settle;

          for (const _ of "i later") {
            yield* app.pressArrow("left");
          }

          const menu = yield* app.render;
          expect(menu).toContain("› $review");
          expect(menu).toContain("$peer-review");
          yield* app.pressKey("TAB");
          expect(yield* app.render).not.toContain("Esc dismiss");
          yield* app.typeText("!");
          expect(submitted).toEqual([]);
          yield* app.pressEnter;
          expect(submitted).toEqual(["📝 Use $review! later"]);
        }),
      ),
    );
  });

  test("when choosing or dismissing commands during a turn, keeps editing separate from queueing and history", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const harness = yield* makeHarness({ sendTurn: () => Effect.never });

          const app = yield* OpenTuiTest.mount(ChatTerminalApp, harness.props, {
            width: 60,
            height: 20,
            kittyKeyboard: true,
          }).pipe(Effect.provide(harness.backendLayer));

          yield* app.typeText("first");
          yield* app.pressEnter;
          yield* app.typeText("/");
          expect(yield* app.render).toContain("› /attach");
          yield* app.pressArrow("down");
          expect(yield* app.render).toContain("› /exit");
          yield* app.pressEscape;
          yield* app.pressArrow("up");
          expect(yield* app.render).toMatch(/│ first/);
          yield* app.pressArrow("down");
          yield* app.typeText("at");
          yield* app.pressEnter;
          expect(yield* app.render).toContain("│ /attach ");
          expect(yield* app.render).not.toContain("Queued ·");
          yield* app.typeText("notes.md");
          yield* app.pressEnter;
          expect(yield* app.render).toContain("1 attached");
          yield* app.typeText("second");
          yield* app.pressEnter;
          yield* app.typeText("/q");
          yield* app.pressKey("TAB");
          expect(yield* app.render).toContain("› remove");
          expect(yield* app.render).not.toContain("Retry the failed message");
          yield* app.pressKey("TAB");
          yield* app.typeText("1");
          yield* app.pressEnter;
          expect(yield* app.render).not.toContain("Queued ·");
        }),
      ),
    );
  });

  test("when completing /attach paths, drills into directories, filters dotfiles, supports ~/, and attaches selected files", async () => {
    const sent: Array<ChatTurnRequest> = [];

    const directories = new Map<string, ReadonlyArray<PathEntry>>([
      [
        "",
        [
          { name: ".git", kind: "directory" },
          { name: "docs", kind: "directory" },
          { name: ".env", kind: "file" },
          { name: "README.md", kind: "file" },
        ],
      ],
      [
        "docs/",
        [
          { name: "notes.md", kind: "file" },
          { name: "screen shot.png", kind: "file" },
        ],
      ],
      ["~/", [{ name: "Desktop", kind: "directory" }]],
      ["~/Desktop/", [{ name: "capture.png", kind: "file" }]],
    ]);

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const harness = yield* makeHarness({
            listPathEntries: (directory) => Effect.succeed(directories.get(directory) ?? []),
            sendTurn: (command, onSession) => {
              sent.push(command);

              return onSession("session-1");
            },
          });

          const app = yield* OpenTuiTest.mount(ChatTerminalApp, harness.props, {
            width: 60,
            height: 20,
            kittyKeyboard: true,
          }).pipe(Effect.provide(harness.backendLayer));

          yield* app.typeText("/at");
          yield* app.pressKey("TAB");
          yield* app.settle;

          const rootMenu = yield* app.render;
          expect(rootMenu).toContain("› docs/");
          expect(rootMenu).toContain("README.md");
          expect(rootMenu).not.toContain(".env");
          expect(rootMenu).not.toContain(".git/");

          // Typing '.' reveals dotfiles.
          yield* app.typeText(".");
          expect(yield* app.render).toContain(".env");
          yield* app.pressKey("BACKSPACE");

          // Pressing Enter on a directory drills into it instead of submitting.
          yield* app.pressEnter;
          yield* app.settle;
          const docsMenu = yield* app.render;
          expect(docsMenu).toContain("│ /attach docs/");
          expect(docsMenu).toContain("› notes.md");
          expect(docsMenu).toContain("screen shot.png");
          expect(docsMenu).not.toContain("1 attached");

          // Case-insensitive match completes a file with spaces and dismisses the menu.
          yield* app.typeText("SCREEN");
          yield* app.pressKey("TAB");
          const completed = yield* app.render;
          expect(completed).toContain("│ /attach docs/screen shot.png");
          expect(completed).not.toContain("Esc dismiss");

          yield* app.pressEnter;
          expect(yield* app.render).toContain("1 attached");

          // Completing ~ expands to ~/ and loads home directory entries.
          yield* app.typeText("/attach ~");
          yield* app.pressKey("TAB");
          yield* app.settle;
          expect(yield* app.render).toContain("› Desktop/");

          yield* app.pressKey("TAB");
          yield* app.settle;
          expect(yield* app.render).toContain("› capture.png");
          yield* app.pressKey("TAB");
          yield* app.pressEnter;
          expect(yield* app.render).toContain("2 attached");

          yield* app.typeText("Check these");
          yield* app.pressEnter;
          expect(sent).toEqual([
            {
              action: "new",
              text: "Check these",
              attachments: ["docs/screen shot.png", "~/Desktop/capture.png"],
            },
          ]);
        }),
      ),
    );
  });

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
            props: { color: true, richColor: true, initialWidth: 70, initialHeight: 28 },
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
                richColor: false,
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

  test("when constructing the Markdown renderable with an initial code block, renders it without throwing", async () => {
    const setup = await createTestRenderer({ width: 60, height: 12 });

    try {
      const MarkdownNode = markdownRenderables(true).markdown;

      const node = new MarkdownNode(setup.renderer.root.ctx, {
        content: "```js\nconst value = 1;\n```",
      });

      setup.renderer.root.add(node);
      await setup.renderOnce();

      const frame = setup.captureCharFrame();
      expect(frame).toContain("╭─ js ─");
      expect(frame).toContain("const value = 1;");
    } finally {
      await setup.dispose();
    }
  });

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

  test.each([
    ["/approve", { action: "approve", always: false }, "Approved."],
    ["/approve-always", { action: "approve", always: true }, "Approved and saved rule: rm"],
    ["/deny", { action: "deny", always: false }, "Denied. Nothing was executed."],
  ] as const)(
    "when a turn waits for approval, holds the queue and %s decides and resumes the run",
    async (typed, expected, outcome) => {
      const commands: Array<ChatTurnRequest> = [];
      const decisions: Array<ApprovalDecision> = [];
      const resumed = Promise.withResolvers<void>();
      const drained = Promise.withResolvers<void>();

      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const harness = yield* makeHarness({
              props: { initialWidth: 70, initialHeight: 28 },
              sendTurn: (command, onSession, output) =>
                Effect.gen(function* () {
                  commands.push(command);
                  yield* onSession("session-1");

                  if (command.action === "resume") {
                    yield* output.answer("Ran it");
                    resumed.resolve();

                    return null;
                  }

                  if (commands.length > 1) {
                    drained.resolve();

                    return null;
                  }

                  return waitingApproval;
                }),
              decide: (decision) =>
                Effect.sync(() => {
                  decisions.push(decision);

                  return outcome;
                }),
            });

            const app = yield* OpenTuiTest.mount(ChatTerminalApp, harness.props, {
              width: 70,
              height: 28,
              renderables: markdownRenderables(false),
            }).pipe(Effect.provide(harness.backendLayer));

            yield* app.typeText("Clean the build");
            yield* app.pressEnter;
            yield* app.settle;
            yield* app.typeText("Next");
            yield* app.pressEnter;
            yield* app.settle;

            const waitingFrame = yield* app.render;
            expect(waitingFrame).toContain("Command needs approval");
            expect(waitingFrame).toContain("rm -rf build");
            expect(waitingFrame).toContain("/approve · /approve-always · /deny");
            expect(waitingFrame).toContain("Waiting for approval");
            expect(waitingFrame).toContain("1. Next");
            expect(commands).toHaveLength(1);

            yield* app.typeText(typed);
            yield* app.pressEnter;
            yield* Effect.promise(() => resumed.promise);
            yield* Effect.promise(() => drained.promise);
            yield* app.settle;

            const finalFrame = yield* app.render;
            expect(decisions).toEqual([{ id: "approval-1", ...expected }]);
            expect(commands).toEqual([
              { action: "new", text: "Clean the build" },
              { action: "resume", runId: "run-1" },
              { action: "send", id: "session-1", text: "Next" },
            ]);
            expect(finalFrame).toContain(outcome);
            expect(finalFrame).toContain("Ran it");
            expect(finalFrame).not.toContain("needs approval");
          }),
        ),
      );
    },
  );

  test("when a reopened session waits on an approval that has ended, reports it and pauses the queue", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const harness = yield* makeHarness({
            props: { sessionId: "session-1", initialWidth: 70, initialHeight: 28 },
            waitingApproval,
            decide: () =>
              Effect.fail(
                new WorkerRequestError({ message: "This approval has already ended (expired)." }),
              ),
          });

          const app = yield* OpenTuiTest.mount(ChatTerminalApp, harness.props, {
            width: 70,
            height: 28,
            renderables: markdownRenderables(false),
          }).pipe(Effect.provide(harness.backendLayer));

          yield* app.settle;
          expect(yield* app.render).toContain("Command needs approval");

          yield* app.typeText("/appr");
          yield* app.settle;
          expect(yield* app.render).toContain("› /approve");
          expect(yield* app.render).toContain("/approve-always");
          yield* app.pressKey("u", { ctrl: true });

          yield* app.typeText("/approve");
          yield* app.pressEnter;
          yield* app.settle;

          const failedFrame = yield* app.render;
          expect(failedFrame).toContain("This approval has already ended (expired).");
          expect(failedFrame).toContain("Queue paused");
          expect(failedFrame).not.toContain("needs approval");

          yield* app.typeText("/deny");
          yield* app.pressEnter;
          yield* app.settle;
          expect(yield* app.render).toContain("No action is waiting for approval.");
        }),
      ),
    );
  });

  test("when typing Shift+Enter, pasting multiline text, and recalling history, preserves newlines and drafts", async () => {
    const submitted: Array<string> = [];

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const harness = yield* makeHarness({
            props: { initialWidth: 70, initialHeight: 24 },
            sendTurn: (command, onSession, output) =>
              Effect.gen(function* () {
                submitted.push(command.action === "resume" ? "" : command.text);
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
              richColor: true,
              expression: "happy",
              initialWidth: 70,
              initialHeight: 20,
            },
          });

          const noMascotHarness = yield* makeHarness({
            props: {
              color: false,
              richColor: false,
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

  test("when diagnostics and errors arrive, strips control sequences and styles errors distinctly from neutral info", async () => {
    let calls = 0;

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const harness = yield* makeHarness({
            props: { color: true, richColor: false, initialWidth: 70, initialHeight: 32 },
            sendTurn: (_command, onSession, output) =>
              Effect.gen(function* () {
                calls++;
                yield* onSession("session-1");

                if (calls === 1) {
                  yield* output.answer("Safe\u001b[2J text\u001b]0;bad title\u0007");

                  return;
                }

                return yield* Effect.fail(
                  new WorkerRequestError({ message: "Provider rate limit" }),
                );
              }),
          });

          const app = yield* OpenTuiTest.mount(ChatTerminalApp, harness.props, {
            width: 70,
            height: 32,
            renderables: markdownRenderables(true),
          }).pipe(Effect.provide(harness.backendLayer));

          yield* harness.emitDiagnostic("Optional session naming failed");
          yield* app.typeText("Hello");
          yield* app.pressEnter;
          yield* app.settle;

          yield* app.typeText("Trigger error");
          yield* app.pressEnter;
          yield* app.settle;

          const frame = yield* app.render;
          expect(frame).toContain("Optional session naming failed");
          expect(frame).toContain("Safe text");
          expect(frame).not.toContain("bad title");
          expect(frame).toContain("Error");
          expect(frame).toContain("Provider rate limit");

          const captured = app.setup.captureSpans();

          const spanFor = (needle: string) =>
            captured.lines.flatMap((line) => line.spans).find((span) => span.text.includes(needle));

          const infoLabel = spanFor("Info");
          const errorLabel = spanFor("Error");
          expect(infoLabel).toBeDefined();
          expect(errorLabel).toBeDefined();
          expect(errorLabel!.fg.equals(infoLabel!.fg)).toBe(false);
        }),
      ),
    );
  });

  test("when a queued message exceeds the terminal width, truncates single-line queue and footer text without wrapping", async () => {
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const harness = yield* makeHarness({
            props: { initialWidth: 50, initialHeight: 18 },
            sendTurn: (_command, onSession) =>
              Effect.gen(function* () {
                yield* onSession("session-1");
                started.resolve();
                yield* Effect.promise(() => release.promise);
              }),
          });

          const app = yield* OpenTuiTest.mount(ChatTerminalApp, harness.props, {
            width: 50,
            height: 18,
            renderables: markdownRenderables(false),
          }).pipe(Effect.provide(harness.backendLayer));

          yield* app.typeText("First");
          yield* app.pressEnter;
          yield* Effect.promise(() => started.promise);

          const longQueued = "Queued item " + "word ".repeat(20) + "TAILMARKER";
          yield* app.typeText(longQueued);
          yield* app.pressEnter;

          const frame = yield* app.render;
          const lines = frame.trimEnd().split("\n");
          const queueRowIndex = lines.findIndex((line) => line.includes("1. Queued item"));
          expect(queueRowIndex).toBeGreaterThanOrEqual(0);
          expect(lines[queueRowIndex] ?? "").toContain("...");
          expect(lines[queueRowIndex + 1]?.trim()).toBe("/queue remove N");
          expect(lines.at(-1) ?? "").toContain("Enter send/queue");
          expect(lines.at(-1) ?? "").toContain("...");
          expect(lines.at(-1) ?? "").toContain("Ctrl-C exit");

          release.resolve();
          yield* app.settle;
        }),
      ),
    );
  });

  test("when Ctrl-D is pressed, ignores it with a draft or active turn and quits when empty while idle or failed", async () => {
    const turnStarted = Promise.withResolvers<void>();
    const releaseTurn = Promise.withResolvers<void>();

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const recorder = TestOpenTuiEvents.makeHostRecorder();

          const harness = yield* makeHarness({
            props: { sessionId: "saved-session" },
            sendTurn: () =>
              Effect.gen(function* () {
                turnStarted.resolve();
                yield* Effect.promise(() => releaseTurn.promise);

                return yield* Effect.fail(new WorkerRequestError({ message: "Turn failed" }));
              }),
          });

          const play = yield* OpenTuiPlay.make(ChatTerminalApp, harness.props).pipe(
            Effect.provide(
              Layer.mergeAll(
                TestHost.layer(),
                harness.backendLayer,
                Layer.succeed(OpenTui.Host, recorder),
              ),
            ),
          );

          const isQuit = Predicate.isTagged("Quit");

          yield* play.type("draft");
          yield* play.expect(Locator.tag("textarea")).toHaveValue("draft");
          yield* play.pressKey("d", { ctrl: true });
          yield* play.expectIgnored();
          expect(recorder.actions.some(isQuit)).toBe(false);

          yield* play.fire(Locator.tag("textarea"), "input", { value: "" });
          yield* play.pressKey("d", { ctrl: true });
          expect(recorder.actions.some(isQuit)).toBe(true);

          recorder.clear();
          yield* play.fire(Locator.tag("textarea"), "submit", { value: "Run and fail" });
          yield* Effect.promise(() => turnStarted.promise);
          expect(play.root.model()?.phase).toBe("thinking");

          yield* play.pressKey("d", { ctrl: true });
          yield* play.expectIgnored();
          expect(recorder.actions.some(isQuit)).toBe(false);

          releaseTurn.resolve();
          yield* waitForCondition(
            "the turn to fail",
            Effect.sync(() => play.root.model()?.phase === "failed"),
          );
          yield* play.pressKey("d", { ctrl: true });
          expect(play.root.model()?.phase).toBe("failed");
          expect(recorder.actions.some(isQuit)).toBe(true);
        }),
      ),
    );
  });

  test("when a queued turn starts after the active turn finishes, scrolls the transcript to the bottom", async () => {
    const firstStarted = Promise.withResolvers<void>();
    const releaseFirst = Promise.withResolvers<void>();
    const secondStarted = Promise.withResolvers<void>();
    let calls = 0;

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const recorder = TestOpenTuiEvents.makeHostRecorder();

          const harness = yield* makeHarness({
            sendTurn: (_command, onSession) =>
              Effect.gen(function* () {
                calls++;
                yield* onSession("session-1");

                if (calls === 1) {
                  firstStarted.resolve();
                  yield* Effect.promise(() => releaseFirst.promise);
                } else {
                  secondStarted.resolve();
                }
              }),
          });

          const play = yield* OpenTuiPlay.make(ChatTerminalApp, harness.props).pipe(
            Effect.provide(
              Layer.mergeAll(
                TestHost.layer(),
                harness.backendLayer,
                Layer.succeed(OpenTui.Host, recorder),
              ),
            ),
          );

          yield* play.fire(Locator.tag("textarea"), "submit", { value: "First" });
          yield* Effect.promise(() => firstStarted.promise);
          yield* play.fire(Locator.tag("textarea"), "submit", { value: "Second" });

          recorder.clear();
          releaseFirst.resolve();
          yield* Effect.promise(() => secondStarted.promise);

          const isScrollTo = Predicate.isTagged("ScrollTo");

          expect(
            recorder.actions.some(
              (action) => action.value === Number.POSITIVE_INFINITY && isScrollTo(action),
            ),
          ).toBe(true);
        }),
      ),
    );
  });

  test.each(["history-failure", "missing-session", "mismatched-session", "interrupted"] as const)(
    "when %s occurs, reports a fatal error and quits",
    async (scenario) => {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const quit = Promise.withResolvers<void>();

            const harness = yield* makeHarness({
              props: {
                sessionId:
                  scenario === "history-failure" ||
                  scenario === "mismatched-session" ||
                  scenario === "interrupted"
                    ? "saved-session"
                    : null,
              },
              loadHistory: () =>
                scenario === "history-failure"
                  ? Effect.fail(new WorkerRequestError({ message: "History unavailable" }))
                  : Effect.succeed([]),
              sendTurn: (_command, onSession) => {
                if (scenario === "missing-session") {
                  return Effect.void;
                }

                if (scenario === "mismatched-session") {
                  return onSession("other-session");
                }

                if (scenario === "interrupted") {
                  return Effect.fail(
                    new AgentError({ reason: "interrupted", message: "Output closed" }),
                  );
                }

                return Effect.void;
              },
            });

            const play = yield* OpenTuiPlay.make(ChatTerminalApp, harness.props).pipe(
              Effect.provide(
                Layer.mergeAll(
                  TestHost.layer(),
                  harness.backendLayer,
                  Layer.succeed(OpenTui.Host, {
                    ...TestOpenTuiEvents.makeHostRecorder(),
                    quit: quit.resolve,
                  }),
                ),
              ),
            );

            if (scenario !== "history-failure") {
              yield* play.fire(Locator.tag("textarea"), "submit", { value: "Hello" });
            }

            yield* Effect.promise(() => quit.promise);
            expect(harness.fatals).toHaveLength(1);
            expect(harness.fatals[0]?.message).toContain(
              {
                "history-failure": "History unavailable",
                "missing-session": "did not return a session identity",
                "mismatched-session": "different session",
                interrupted: "Output closed",
              }[scenario],
            );
          }),
        ),
      );
    },
  );
});

describe.concurrent("runChatTerminal", () => {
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
    loadHistory: () => Effect.succeed({ messages: [], approval: null }),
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

  test("when caller provides Console and a fatal turn error happens after a session exists, captures worker logs in the TUI and prints the resume hint before failing", async () => {
    let transcript = "";
    let submitted = false;
    let acknowledgedLog = false;
    const finished = Promise.withResolvers<void>();

    const child = Bun.spawn(
      [
        process.execPath,
        "--eval",
        `
import { AgentError } from "@poppet/agent";
import { Console, Effect, Result } from "effect";
import { runChatTerminal } from "./terminal.ts";

const leaked = [];
const logRendered = new Promise((resolve) => process.once("SIGUSR2", resolve));

const customConsole = Object.assign({}, console, {
  log: (...values) => leaked.push(values.join(" ")),
  info: (...values) => leaked.push(values.join(" ")),
  warn: (...values) => leaked.push(values.join(" ")),
  error: (...values) => leaked.push(values.join(" ")),
  debug: (...values) => leaked.push(values.join(" ")),
});

const outcome = await Effect.runPromise(
  runChatTerminal({
    loadHistory: () => Effect.succeed({ messages: [], approval: null }),
    send: (_command, onSession) =>
      Effect.gen(function* () {
        yield* onSession("saved-session");
        yield* Console.log("CAPTURED_WORKER_LOG");
        yield* Effect.promise(() => logRendered);
        return yield* Effect.fail(new AgentError({ reason: "interrupted", message: "Output closed" }));
      }),
  }).pipe(
    Effect.provideService(Console.Console, customConsole),
    Effect.result,
  ),
);

console.log(
  "RESULT " +
    JSON.stringify({
      leaked,
      failed: Result.isFailure(outcome),
      message: Result.isFailure(outcome) ? outcome.failure.message : null,
      reason:
        Result.isFailure(outcome) && outcome.failure instanceof AgentError
          ? outcome.failure.reason
          : null,
    }),
);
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
              terminal.write("Hello\r");
            }

            if (!acknowledgedLog && transcript.includes("CAPTURED_WORKER_LOG")) {
              acknowledgedLog = true;
              child.kill("SIGUSR2");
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
        leaked: [],
        failed: true,
        message: "Output closed",
        reason: "interrupted",
      });
      expect(plainTranscript).toContain("CAPTURED_WORKER_LOG");

      const parts = transcript.split("\u001b[?1049l");
      const scrollback = stripVTControlCharacters(parts.at(-1) ?? "");
      expect(scrollback).toContain("poppet chat saved-session");
    } catch (error) {
      process.stderr.write(`${transcript}\n`);
      throw error;
    } finally {
      child.kill("SIGKILL");
      child.terminal?.close();
      await child.exited;
    }
  });
});
