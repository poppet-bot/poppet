import { ChatSettings, Skills, logChatDiagnostic } from "@poppet/agent";
import { Session, SessionSearchQuery } from "@poppet/store";
import { Console, Effect, Option } from "effect";
import { Argument, Command, Flag } from "effect/cli";

import { manageApprovals } from "#src/commands/approvals/approvals";
import type { ApprovalCommand } from "#src/commands/approvals/approvals";
import { describeDecision, waitingApproval } from "#src/commands/chat/approval";
import type { ApprovalDecision } from "#src/commands/chat/approval";
import {
  inspectChat,
  MessageText,
  PruneDays,
  prepareChat,
  sendChat,
} from "#src/commands/chat/chat";
import type { ChatCommand, ChatInspection, ChatWriter } from "#src/commands/chat/chat";
import { printChatInspection } from "#src/commands/chat/format";
import { readChatHistory } from "#src/commands/chat/history";
import { readChatLine, interactiveChat, interactiveChatOutput } from "#src/commands/chat/prompt";
import { runChatTerminal } from "#src/commands/chat/terminal";
import type { ChatTurnOutput } from "#src/commands/chat/terminal";
import type { CLIContext } from "#src/commands/context";
import { attachFlag, booleanFlag, jsonFlag, skillFlag, textArgument } from "#src/commands/flags";

export const chatCommand = (context: CLIContext) => {
  const { runtime, throughWorker, queryWorker, write, writeThinking, readLine } = context;

  const inspect = (command: ChatInspection) =>
    queryWorker(
      { kind: "chat", command },
      (command.action === "search"
        ? ChatSettings.pipe(
            Effect.flatMap(({ toolBytes }) => inspectChat(command, toolBytes)),
            Effect.provide(runtime.chatSettings),
          )
        : inspectChat(command)
      ).pipe(Effect.provide(runtime.store)),
    );

  const runInspection = (command: ChatInspection, json: boolean) =>
    inspect(command).pipe(Effect.flatMap((result) => printChatInspection(json, command, result)));

  const runChat = (
    command: Extract<ChatCommand, { action: "new" | "send" | "resume" }>,
    onSession: ChatWriter = () => Effect.void,
    interactive = false,
    terminalOutput?: ChatTurnOutput,
  ) => {
    return Effect.scoped(
      Effect.gen(function* () {
        const baseOutput =
          terminalOutput ??
          (interactive || command.action === "new"
            ? yield* interactiveChatOutput(write, writeThinking)
            : undefined);

        const output =
          interactive && baseOutput !== undefined
            ? {
                answer: baseOutput.answer,
                reasoning: baseOutput.reasoning,
                announce: (text: string) =>
                  text.startsWith("Session: ") || text.startsWith("Run: ")
                    ? Effect.void
                    : baseOutput.announce(text),
              }
            : baseOutput;

        const submission = yield* prepareChat(command);

        return yield* throughWorker(
          submission,
          sendChat(
            submission,
            output?.answer ?? write,
            (text, sessionId) =>
              Effect.gen(function* () {
                if (sessionId !== undefined) {
                  yield* onSession(sessionId);
                }

                yield* output?.announce(text) ?? logChatDiagnostic(text);
              }),
            output === undefined ? {} : { write: output.reasoning, log: () => Effect.void },
            output === undefined
              ? Console.error
              : (line) => output.announce(line).pipe(Effect.ignore),
          ).pipe(Effect.provide(runtime.chat)),
          onSession,
          output,
        );
      }).pipe(Effect.provide(runtime.config)),
    );
  };

  const runApproval = (command: ApprovalCommand) =>
    queryWorker(
      { kind: "approvals", command },
      manageApprovals(command).pipe(Effect.provide(runtime.store)),
    );

  const fetchHistory = (id: string) =>
    Effect.gen(function* () {
      const inspection = yield* inspect({ action: "show", id });

      return yield* readChatHistory(inspection, id);
    });

  const fetchTerminalHistory = (id: string) =>
    Effect.gen(function* () {
      const inspection = yield* inspect({ action: "show", id });
      const messages = yield* readChatHistory(inspection, id);
      const pending = yield* runApproval({ action: "list" });

      return { messages, approval: yield* waitingApproval(inspection, pending) };
    });

  const decideApproval = (decision: ApprovalDecision) =>
    runApproval(
      decision.action === "approve"
        ? { action: "approve", id: decision.id, ...(decision.always && { always: true }) }
        : { action: "deny", id: decision.id },
    ).pipe(Effect.flatMap(describeDecision));

  const loadHistory = (id: string) =>
    Effect.gen(function* () {
      const messages = yield* fetchHistory(id);

      yield* Effect.forEach(
        messages,
        (message) =>
          Console.log(`\n${message.role === "user" ? "You" : "Poppet"}\n\n${message.text}\n`),
        { discard: true },
      );
    });

  return Command.make(
    "chat",
    {
      id: Argument.String("session").pipe(
        Argument.withSchema(Session.fields.id),
        Argument.optional,
      ),
      skill: skillFlag,
    },
    ({ id, skill }) =>
      Effect.scoped(
        Effect.gen(function* () {
          const options = { sessionId: Option.getOrUndefined(id), skill };

          const rich =
            readLine === readChatLine &&
            process.stdin.isTTY &&
            process.stdout.isTTY &&
            process.env.TERM !== "dumb";

          if (!rich) {
            return yield* interactiveChat(
              options,
              (command, onSession) => runChat(command, onSession, true).pipe(Effect.asVoid),
              readLine,
              (sessionId) => loadHistory(sessionId),
            );
          }

          return yield* runChatTerminal({
            sessionId: options.sessionId,
            skill: options.skill,
            send: (command, onSession, output) =>
              runChat(
                command.action === "resume" ? command : { ...command, approvals: true },
                onSession,
                true,
                output,
              ),
            loadHistory: fetchTerminalHistory,
            decide: decideApproval,
            listSkills: Skills.use((skills) => skills.list).pipe(
              Effect.provide(runtime.skills),
              Effect.orElseSucceed((): ReadonlyArray<string> => []),
            ),
          });
        }),
      ),
  ).pipe(
    Command.withDescription("Chat in the terminal, or manage saved sessions"),
    Command.withSubcommands([
      Command.make(
        "new",
        {
          skill: skillFlag,
          attach: attachFlag,
          text: textArgument("message").pipe(Argument.withSchema(MessageText)),
        },
        ({ text, skill, attach }) => {
          const command: ChatCommand = { action: "new", text, attachments: attach };

          const selected = skill === undefined ? command : { ...command, skill };

          return runChat(selected).pipe(Effect.asVoid);
        },
      ).pipe(Command.withDescription("Start a session")),
      Command.make(
        "send",
        {
          id: Argument.String("session").pipe(Argument.withSchema(Session.fields.id)),
          attach: attachFlag,
          text: textArgument("message").pipe(Argument.withSchema(MessageText)),
        },
        ({ id, text, attach }) =>
          runChat({ action: "send", id, text, attachments: attach }).pipe(Effect.asVoid),
      ).pipe(Command.withDescription("Continue a saved session")),
      Command.make(
        "rename",
        {
          id: Argument.String("session").pipe(Argument.withSchema(Session.fields.id)),
          json: jsonFlag,
          text: textArgument("title").pipe(Argument.withSchema(MessageText)),
        },
        ({ id, text, json }) => runInspection({ action: "rename", id, text }, json),
      ).pipe(Command.withDescription("Rename a saved session")),
      Command.make(
        "delete",
        {
          ids: Argument.String("session").pipe(
            Argument.withSchema(Session.fields.id),
            Argument.variadic({ min: 1 }),
          ),
          json: jsonFlag,
        },
        ({ ids, json }) => runInspection({ action: "delete", ids }, json),
      ).pipe(Command.withDescription("Delete saved sessions and their messages, runs and files")),
      Command.make(
        "prune",
        {
          days: Flag.Int("days").pipe(
            Flag.withSchema(PruneDays),
            Flag.withDescription("Delete sessions with no activity in this many days"),
          ),
          dryRun: booleanFlag("dry-run", "List the sessions without deleting them"),
          json: jsonFlag,
        },
        ({ days, dryRun, json }) => runInspection({ action: "prune", days, dryRun }, json),
      ).pipe(Command.withDescription("Delete sessions idle for a number of days")),
      Command.make("sessions", { json: jsonFlag }, ({ json }) =>
        runInspection({ action: "sessions" }, json),
      ).pipe(Command.withDescription("List sessions")),
      Command.make(
        "search",
        {
          json: jsonFlag,
          query: textArgument("query").pipe(Argument.withSchema(SessionSearchQuery)),
        },
        ({ query, json }) => runInspection({ action: "search", query }, json),
      ).pipe(Command.withDescription("Search completed conversations")),
      Command.make(
        "show",
        {
          id: Argument.String("session").pipe(Argument.withSchema(Session.fields.id)),
          json: jsonFlag,
        },
        ({ id, json }) => runInspection({ action: "show", id }, json),
      ).pipe(Command.withDescription("Show messages and run outcomes")),
    ]),
  );
};
