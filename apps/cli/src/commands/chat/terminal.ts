import { formatWithOptions } from "node:util";

import { OpenTui, OpenTuiCommand, OpenTuiHost, OpenTuiSubscription } from "@effect/ui-opentui";
import { AgentError } from "@poppet/agent";
import { Console, Effect, Layer, Queue, Stream } from "effect";
import { Component, Head, Subscription } from "effect/ui";

import type { ApprovalDecision, ParkedApproval } from "#src/commands/chat/approval";
import type { ChatWriter } from "#src/commands/chat/chat";
import { pickMascotExpression } from "#src/commands/chat/mascot";
import type { MascotExpression } from "#src/commands/chat/mascot";
import { listPathEntries } from "#src/commands/chat/paths";
import type { PathEntry } from "#src/commands/chat/paths";
import {
  ChatTerminalBackend,
  LoadChatHistory,
  LoadPathEntries,
  LoadSkillNames,
  ResolveApproval,
  SendChatTurn,
} from "#src/commands/chat/tui/backend";
import type {
  ChatTerminalBackendService,
  ChatTerminalHistory,
  ChatTurnOutput,
  ChatTurnRequest,
} from "#src/commands/chat/tui/backend";
import { attachPathTarget, completionMenu } from "#src/commands/chat/tui/completion";
import { PositionCursor } from "#src/commands/chat/tui/cursor";
import { markdownRenderables } from "#src/commands/chat/tui/markdown";
import {
  appendMessage,
  appendStreamed,
  applyLoadedHistory,
  ChatAppMessage,
  ChatAppModelSchema,
  ChatAppPropsSchema,
  cleanTerminalText,
  dispatchNextTurn,
  finishStreamingMessages,
  initialModel,
  insertSessionMessage,
  recallHistory,
  submitDraft,
} from "#src/commands/chat/tui/state";
import type { ChatAppModel, ChatAppProps, QueuedMessage } from "#src/commands/chat/tui/state";
import { renderChatView, transcriptRef } from "#src/commands/chat/tui/view";

export type { ChatTurnOutput } from "#src/commands/chat/tui/backend";

const scrollTranscriptToBottom = () =>
  OpenTuiCommand.scrollTo(transcriptRef, Number.POSITIVE_INFINITY, () =>
    ChatAppMessage.FinishedScroll(),
  );

const sendTurnCommand = (model: ChatAppModel, skill: string | null, turn: QueuedMessage) =>
  SendChatTurn.make({
    sessionId: model.sessionId,
    skill,
    text: turn.text,
    attachments: [...turn.attachments],
  });

const syncPathCompletion = (model: ChatAppModel) => {
  const target = attachPathTarget(model.draft, model.cursor);

  if (!target || model.pathCompletion?.directory === target.directory) {
    return { model, command: null };
  }

  return {
    model: {
      ...model,
      pathCompletion: { directory: target.directory, entries: [] },
    },
    command: LoadPathEntries.make({ directory: target.directory }),
  };
};

const ChatTerminalAppBase = OpenTui.component({
  name: "PoppetChat",
  props: ChatAppPropsSchema,
  model: ChatAppModelSchema,
  message: ChatAppMessage,
}).make({
  init: ($) => {
    const model = initialModel($.props);

    if ($.props.sessionId !== null) {
      return $.set(model).run(LoadChatHistory.make({ sessionId: $.props.sessionId }));
    }

    return model;
  },
  update: {
    UpdatedDraft: ($, { value }) => {
      const draft = cleanTerminalText(value);

      if (draft === $.model.draft) {
        return $.model;
      }

      const updated: ChatAppModel = {
        ...$.model,
        draft,
        completionIndex: 0,
        dismissedCursor: null,
      };

      const next = syncPathCompletion(updated);

      if (next.command !== null) {
        return $.set(next.model).run(next.command);
      }

      if (next.model.skillNames === null && draft.includes("$")) {
        return $.set({ ...next.model, skillNames: [] }).run(LoadSkillNames.make());
      }

      return $.set(next.model);
    },
    LoadedSkillNames: ($, { names }) => $.evolve({ skillNames: names }),
    LoadedPathEntries: ($, { directory, entries }) =>
      $.model.pathCompletion?.directory === directory
        ? $.evolve({ pathCompletion: { directory, entries }, completionIndex: 0 })
        : $.model,
    MovedCursor: ($, { cursor }) => {
      if (cursor === $.model.cursor) {
        return $.model;
      }

      const next = syncPathCompletion({ ...$.model, cursor, completionIndex: 0 });

      return next.command !== null ? $.set(next.model).run(next.command) : $.set(next.model);
    },
    SelectedCompletion: ($, { index }) => $.evolve({ completionIndex: index }),
    DismissedCompletion: ($) => $.evolve({ dismissedCursor: $.model.cursor }),
    AcceptedCompletion: ($) => {
      const menu = completionMenu($.model);

      if (!menu) {
        return $.model;
      }

      const suffix = $.model.draft.slice(menu.end);
      const { name, argument, continue: keepOpen } = menu.selected;
      const space = argument && !/^\s/u.test(suffix) ? " " : "";
      const draft = $.model.draft.slice(0, menu.start) + name + space + suffix;
      const cursor = menu.start + name.length + (argument ? 1 : 0);

      const next = syncPathCompletion({
        ...$.model,
        draft,
        cursor,
        completionIndex: 0,
        dismissedCursor: argument || keepOpen ? null : cursor,
      });

      return next.command !== null
        ? $.set(next.model).run(PositionCursor.make({ draft, cursor }), next.command)
        : $.set(next.model).run(PositionCursor.make({ draft, cursor }));
    },
    SubmittedDraft: ($, { value }) => {
      const result = submitDraft($.model, value);

      if (result.quit) {
        return $.set(result.model).run(OpenTuiCommand.quit());
      }

      if (result.turn !== null) {
        return $.set(result.model).run(
          sendTurnCommand(result.model, $.props.skill, result.turn),
          scrollTranscriptToBottom(),
        );
      }

      if (result.answer !== undefined && result.model.sessionId !== null) {
        return $.set(result.model).run(
          ResolveApproval.make({ sessionId: result.model.sessionId, ...result.answer }),
          scrollTranscriptToBottom(),
        );
      }

      return $.set(result.model);
    },
    RecalledHistory: ($, { direction }) => {
      const next = syncPathCompletion({
        ...$.model,
        ...recallHistory($.model, direction),
        dismissedCursor: null,
        completionIndex: 0,
      });

      return next.command !== null ? $.set(next.model).run(next.command) : $.set(next.model);
    },
    ScrolledTranscript: ($, { delta }) =>
      $.run(
        OpenTuiCommand.scrollBy(transcriptRef, { x: 0, y: delta }, () =>
          ChatAppMessage.FinishedScroll(),
        ),
      ),
    FinishedScroll: ($) => $.model,
    Resized: ($, { width, height }) => $.evolve({ width, height }),
    TickedActivity: ($) => $.evolve({ activityFrame: (frame) => frame + 1 }),
    LoadedHistory: ($, { messages, approval }) => {
      const result = applyLoadedHistory($.model, messages, approval);

      if (result.turn !== null) {
        return $.set(result.model).run(
          sendTurnCommand(result.model, $.props.skill, result.turn),
          scrollTranscriptToBottom(),
        );
      }

      return $.set(result.model).run(scrollTranscriptToBottom());
    },
    FailedHistory: ($) => $.run(OpenTuiCommand.quit()),
    AcknowledgedSession: ($, { id }) =>
      $.set({
        ...$.model,
        sessionId: id,
        ...insertSessionMessage($.model, id),
      }),
    ReceivedReasoning: ($, { text }) =>
      $.set({
        ...$.model,
        ...appendStreamed($.model, "Thinking", text),
      }),
    ReceivedAnswer: ($, { text }) => {
      if (text.length === 0) {
        return $.model;
      }

      return $.set({
        ...$.model,
        phase: "responding",
        ...appendStreamed($.model, "Poppet", text),
      });
    },
    ReceivedDiagnostic: ($, { text }) => {
      const cleaned = cleanTerminalText(text).trim();

      if (cleaned.length === 0) {
        return $.model;
      }

      return $.set({
        ...$.model,
        ...appendMessage($.model, "Info", cleaned),
      });
    },
    CompletedTurn: ($) => {
      const dispatched = dispatchNextTurn({
        ...$.model,
        messages: finishStreamingMessages($.model.messages),
        active: null,
        phase: "idle",
      });

      if (dispatched.turn !== null) {
        return $.set(dispatched.model).run(
          sendTurnCommand(dispatched.model, $.props.skill, dispatched.turn),
          scrollTranscriptToBottom(),
        );
      }

      return $.set(dispatched.model);
    },
    ParkedTurn: ($, { approval }) =>
      $.set({
        ...$.model,
        messages: finishStreamingMessages($.model.messages),
        approval,
        phase: "waiting",
      }).run(scrollTranscriptToBottom()),
    FailedTurn: ($, { message, fatal }) => {
      const finishedMessages = finishStreamingMessages($.model.messages);

      if (fatal) {
        return $.set({
          ...$.model,
          messages: finishedMessages,
          phase: "failed",
        }).run(OpenTuiCommand.quit());
      }

      const withError: ChatAppModel = {
        ...$.model,
        messages: finishedMessages,
        paused: true,
        phase: "failed",
      };

      return $.set({
        ...withError,
        ...appendMessage(withError, "Error", cleanTerminalText(message)),
      });
    },
    RequestedQuit: ($) => $.run(OpenTuiCommand.quit()),
  },
  subscriptions: ({ model }) => [
    OpenTuiSubscription.onResize(({ width, height }) => ChatAppMessage.Resized({ width, height })),
    OpenTuiSubscription.onKeyPress(
      (event) => {
        if (event.ctrl && !event.meta && !event.option && event.key === "c") {
          return ChatAppMessage.RequestedQuit();
        }

        if (
          event.ctrl &&
          !event.meta &&
          !event.option &&
          event.key === "d" &&
          model.draft.length === 0 &&
          model.phase !== "thinking" &&
          model.phase !== "responding"
        ) {
          return ChatAppMessage.RequestedQuit();
        }

        if (!event.ctrl && !event.meta && !event.option && !event.shift) {
          const menu = completionMenu(model);

          if (menu) {
            if (event.key === "escape") {
              return ChatAppMessage.DismissedCompletion();
            }

            if (event.key === "up" || event.key === "down") {
              const step = event.key === "up" ? -1 : 1;

              return ChatAppMessage.SelectedCompletion({
                index: (menu.index + step + menu.items.length) % menu.items.length,
              });
            }

            const partial = menu.query !== menu.selected.name || model.cursor !== menu.end;

            const needsArgument =
              menu.selected.argument === "required" && model.draft.slice(menu.end).trim() === "";

            const enter = event.key === "return" || event.key === "kpenter";

            if (
              event.key === "tab" ||
              (enter && (partial || needsArgument || menu.selected.continue))
            ) {
              return ChatAppMessage.AcceptedCompletion();
            }
          }
        }

        const pageStep = Math.max(1, model.height - 8);

        if (event.key === "pageup") {
          return ChatAppMessage.ScrolledTranscript({ delta: -pageStep });
        }

        if (event.key === "pagedown") {
          return ChatAppMessage.ScrolledTranscript({ delta: pageStep });
        }

        if (
          !event.ctrl &&
          !event.meta &&
          !event.option &&
          !event.shift &&
          model.history.length > 0 &&
          (model.historyIndex < model.history.length || !model.draft.includes("\n"))
        ) {
          if (event.key === "up") {
            return ChatAppMessage.RecalledHistory({ direction: -1 });
          }

          if (event.key === "down") {
            return ChatAppMessage.RecalledHistory({ direction: 1 });
          }
        }

        return undefined;
      },
      { preventDefault: true },
    ),
    Subscription.make("diagnostics", "live", () =>
      Stream.unwrap(
        ChatTerminalBackend.use((backend) =>
          Effect.succeed(
            backend.diagnostics.pipe(
              Stream.map((text) => ChatAppMessage.ReceivedDiagnostic({ text })),
            ),
          ),
        ),
      ),
    ),
    ...(model.phase === "thinking" || model.phase === "responding"
      ? [
          Subscription.make("activity-tick", "active", () =>
            Stream.tick("100 millis").pipe(Stream.as(ChatAppMessage.TickedActivity())),
          ),
        ]
      : []),
  ],
  head: () => [Head.title("Poppet chat")],
  view: (h, model) => renderChatView(h, model, h.props),
});

export const ChatTerminalApp = ChatTerminalAppBase.pipe(
  Component.provide(
    Layer.mergeAll(
      LoadChatHistory.layer,
      LoadPathEntries.layer,
      LoadSkillNames.layer,
      SendChatTurn.layer,
      ResolveApproval.layer,
    ),
  ),
);

type Failure = { readonly message: string };

export interface RunChatTerminalOptions<
  E extends Failure,
  R,
  EH extends Failure = E,
  ED extends Failure = E,
> {
  readonly sessionId?: string | undefined;
  readonly skill?: string | undefined;
  readonly send: (
    command: ChatTurnRequest,
    onSession: ChatWriter,
    output: ChatTurnOutput,
  ) => Effect.Effect<ParkedApproval | null, E, R>;
  readonly listSkills?: Effect.Effect<ReadonlyArray<string>, never, R>;
  readonly listPathEntries?: (
    directory: string,
  ) => Effect.Effect<ReadonlyArray<PathEntry>, never, R>;
  readonly loadHistory: (sessionId: string) => Effect.Effect<ChatTerminalHistory, EH, R>;
  readonly decide: (decision: ApprovalDecision) => Effect.Effect<string, ED, R>;
  readonly color?: boolean | undefined;
  readonly richColor?: boolean | undefined;
  readonly expression?: MascotExpression | undefined;
}

const ignoreWriteError = () => {};

const writeExitSummary = (sessionId: string | undefined, waiting: boolean) => {
  process.stdout.on("error", ignoreWriteError);

  try {
    process.stdout.write(
      sessionId === undefined
        ? "Chat closed. No session was created.\n"
        : waiting
          ? `An action is waiting for approval. Reopen this session to approve or deny it:\n  poppet chat ${sessionId}\n`
          : `Resume this session with:\n  poppet chat ${sessionId}\n`,
    );
  } catch {
    // The PTY may have hung up before the summary is written.
  } finally {
    // Async EPIPE errors from a hung-up PTY arrive on a later tick.
    setImmediate(() => {
      process.stdout.off("error", ignoreWriteError);
    });
  }
};

const makeDiagnosticConsole = (
  base: Console.Console,
  queue: Queue.Queue<string>,
): Console.Console => {
  const diagnostic = (...values: ReadonlyArray<unknown>) => {
    Queue.offerUnsafe(queue, formatWithOptions({ colors: false }, ...values));
  };

  return Object.assign({}, base, {
    log: diagnostic,
    info: diagnostic,
    debug: diagnostic,
    warn: diagnostic,
    error: diagnostic,
  });
};

export const runChatTerminal = <
  E extends Failure,
  R,
  EH extends Failure = E,
  ED extends Failure = E,
>(
  options: RunChatTerminalOptions<E, R, EH, ED>,
): Effect.Effect<void, E | EH | ED | AgentError, R> =>
  Effect.gen(function* () {
    if (options.sessionId !== undefined && options.skill !== undefined) {
      return yield* Effect.fail(
        new AgentError({
          reason: "invalid-request",
          message: "A resumed session keeps its saved skill. Omit --skill.",
        }),
      );
    }

    const baseConsole = yield* Console.Console;
    const services = yield* Effect.context<R>();
    const diagnosticQueue = yield* Queue.unbounded<string>();
    const diagnosticConsole = makeDiagnosticConsole(baseConsole, diagnosticQueue);

    let lastSessionId = options.sessionId;
    let waiting = false;
    let lastBackendError: E | EH | ED | AgentError | undefined;
    let fatalError: E | EH | ED | AgentError | undefined;

    const color = options.color ?? !process.env.NO_COLOR;
    const richColor = options.richColor ?? (color && (process.stdout.hasColors?.(256) ?? false));

    const run = <A, F extends E | EH | ED>(effect: Effect.Effect<A, F, R>) =>
      effect.pipe(
        Effect.tapError((error) =>
          Effect.sync(() => {
            lastBackendError = error;
          }),
        ),
        Effect.provideService(Console.Console, diagnosticConsole),
        Effect.provide(services),
      );

    const backend: ChatTerminalBackendService = {
      listSkills: (options.listSkills ?? Effect.succeed([])).pipe(Effect.provide(services)),
      listPathEntries: (directory) =>
        (options.listPathEntries?.(directory) ?? listPathEntries(directory)).pipe(
          Effect.provide(services),
        ),
      loadHistory: (sessionId) =>
        run(options.loadHistory(sessionId)).pipe(
          Effect.tap((history) =>
            Effect.sync(() => {
              waiting = history.approval !== null;
            }),
          ),
        ),
      sendTurn: (command, onSession, output) =>
        run(options.send(command, onSession, output)).pipe(
          Effect.tap((approval) =>
            Effect.sync(() => {
              waiting = approval !== null;
            }),
          ),
        ),
      decide: (decision) =>
        run(options.decide(decision)).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              waiting = false;
            }),
          ),
        ),
      diagnostics: Stream.fromQueue(diagnosticQueue),
      onSession: (id) => {
        lastSessionId = id;
      },
      onFatal: (error) => {
        if (error instanceof AgentError) {
          fatalError = error;
        } else if (lastBackendError !== undefined && lastBackendError.message === error.message) {
          fatalError = lastBackendError;
        } else {
          fatalError = new AgentError({ reason: "interrupted", message: error.message });
        }
      },
    };

    const props: ChatAppProps = {
      sessionId: options.sessionId ?? null,
      skill: options.skill ?? null,
      color,
      richColor,
      expression: options.expression ?? pickMascotExpression(),
      initialWidth: Math.max(1, process.stdout.columns || 80),
      initialHeight: Math.max(1, process.stdout.rows || 24),
    };

    yield* OpenTuiHost.run(ChatTerminalApp, props, {
      renderer: {
        screenMode: "alternate-screen",
        consoleMode: "disabled",
        exitOnCtrlC: false,
        useKittyKeyboard: { disambiguate: true, alternateKeys: true },
        renderables: markdownRenderables(color),
      },
    }).pipe(
      Effect.provideService(ChatTerminalBackend, backend),
      Effect.provideService(Console.Console, diagnosticConsole),
    );

    if (fatalError !== undefined) {
      if (lastSessionId !== undefined) {
        writeExitSummary(lastSessionId, waiting);
      }

      return yield* Effect.fail(fatalError);
    }

    writeExitSummary(lastSessionId, waiting);
  });
