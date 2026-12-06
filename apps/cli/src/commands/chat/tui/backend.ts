import { AgentError } from "@poppet/agent";
import { Context, Effect, Queue, Schema, Stream } from "effect";
import { Command } from "effect/ui";

import { ApprovalDecision } from "#src/commands/chat/approval";
import type { ParkedApproval } from "#src/commands/chat/approval";
import type { ChatCommand, ChatReasoningWriter, ChatWriter } from "#src/commands/chat/chat";
import type { ChatHistoryMessage } from "#src/commands/chat/history";
import type { PathEntry } from "#src/commands/chat/paths";
import { ChatAppMessage } from "#src/commands/chat/tui/state";
import type { ChatAppMessageType } from "#src/commands/chat/tui/state";

export interface ChatTurnOutput {
  readonly answer: ChatWriter;
  readonly reasoning: ChatReasoningWriter;
  readonly announce: ChatWriter;
}

export type ChatTurnRequest = Extract<ChatCommand, { action: "new" | "send" | "resume" }>;

export interface ChatTerminalHistory {
  readonly messages: ReadonlyArray<ChatHistoryMessage>;
  readonly approval: ParkedApproval | null;
}

export interface ChatTerminalBackendService {
  readonly listSkills: Effect.Effect<ReadonlyArray<string>>;
  readonly listPathEntries: (directory: string) => Effect.Effect<ReadonlyArray<PathEntry>>;
  readonly loadHistory: (
    sessionId: string,
  ) => Effect.Effect<ChatTerminalHistory, { readonly message: string }>;
  readonly sendTurn: (
    command: ChatTurnRequest,
    onSession: ChatWriter,
    output: ChatTurnOutput,
  ) => Effect.Effect<ParkedApproval | null, { readonly message: string }>;
  readonly decide: (
    decision: ApprovalDecision,
  ) => Effect.Effect<string, { readonly message: string }>;
  readonly diagnostics: Stream.Stream<string>;
  readonly onSession: (id: string) => void;
  readonly onFatal: (error: { readonly message: string }) => void;
}

export class ChatTerminalBackend extends Context.Service<
  ChatTerminalBackend,
  ChatTerminalBackendService
>()("@poppet/cli/ChatTerminalBackend") {}

const isInterruptedAgentError = (error: { readonly message: string }) =>
  error instanceof AgentError && error.reason === "interrupted";

export class LoadSkillNames extends Command.Service<LoadSkillNames>()("chat/LoadSkillNames", {
  success: ChatAppMessage,
}) {
  static readonly layer = this.toLayer(
    ChatTerminalBackend.useSync(
      (backend) => () =>
        backend.listSkills.pipe(
          Effect.map((names) => ChatAppMessage.LoadedSkillNames({ names: [...names] })),
        ),
    ),
  );
}

export class LoadPathEntries extends Command.Service<LoadPathEntries>()("chat/LoadPathEntries", {
  args: { directory: Schema.String },
  success: ChatAppMessage,
}) {
  static readonly layer = this.toLayer(
    ChatTerminalBackend.useSync(
      (backend) =>
        ({ directory }) =>
          backend
            .listPathEntries(directory)
            .pipe(
              Effect.map((entries) =>
                ChatAppMessage.LoadedPathEntries({ directory, entries: [...entries] }),
              ),
            ),
    ),
  );
}

export class LoadChatHistory extends Command.Service<LoadChatHistory>()("chat/LoadHistory", {
  args: { sessionId: Schema.String },
  success: ChatAppMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const backend = yield* ChatTerminalBackend;

      return ({ sessionId }) =>
        backend.loadHistory(sessionId).pipe(
          Effect.match({
            onSuccess: ({ messages, approval }) =>
              ChatAppMessage.LoadedHistory({ messages: [...messages], approval }),
            onFailure: (error) => {
              backend.onFatal(error);

              return ChatAppMessage.FailedHistory();
            },
          }),
        );
    }),
  );
}

const turnStream = (
  backend: ChatTerminalBackendService,
  command: ChatTurnRequest,
  sessionId: string | null,
) =>
  Stream.callback<ChatAppMessageType>((queue) =>
    Effect.gen(function* () {
      let acknowledged = sessionId;

      const onSession: ChatWriter = (id) =>
        Effect.suspend(() => {
          if (acknowledged !== null && acknowledged !== id) {
            return Effect.fail(
              new AgentError({
                reason: "interrupted",
                message: "The chat returned a different session. The prompt has stopped.",
              }),
            );
          }

          const isNew = acknowledged === null;
          acknowledged = id;
          backend.onSession(id);

          if (isNew) {
            Queue.offerUnsafe(queue, ChatAppMessage.AcknowledgedSession({ id }));
          }

          return Effect.void;
        });

      const output: ChatTurnOutput = {
        answer: (chunk) =>
          Effect.sync(() => {
            if (chunk.length > 0) {
              Queue.offerUnsafe(queue, ChatAppMessage.ReceivedAnswer({ text: chunk }));
            }
          }),
        reasoning: (event) =>
          Effect.sync(() => {
            if (event.type === "reasoning-delta" && event.text.length > 0) {
              Queue.offerUnsafe(queue, ChatAppMessage.ReceivedReasoning({ text: event.text }));
            }
          }),
        announce: (line) =>
          Effect.sync(() => {
            Queue.offerUnsafe(queue, ChatAppMessage.ReceivedDiagnostic({ text: line }));
          }),
      };

      yield* backend.sendTurn(command, onSession, output).pipe(
        Effect.match({
          onSuccess: (approval) => {
            if (acknowledged === null) {
              const missingSession = new AgentError({
                reason: "invalid-request",
                message:
                  "The worker did not return a session identity. Inspect the printed session ID and restart the worker before continuing. The request was not retried.",
              });

              backend.onFatal(missingSession);
              Queue.offerUnsafe(
                queue,
                ChatAppMessage.FailedTurn({ message: missingSession.message, fatal: true }),
              );
            } else {
              Queue.offerUnsafe(
                queue,
                approval === null
                  ? ChatAppMessage.CompletedTurn()
                  : ChatAppMessage.ParkedTurn({ approval }),
              );
            }

            Queue.endUnsafe(queue);
          },
          onFailure: (error) => {
            const fatal = acknowledged === null || isInterruptedAgentError(error);

            if (fatal) {
              backend.onFatal(error);
            }

            Queue.offerUnsafe(queue, ChatAppMessage.FailedTurn({ message: error.message, fatal }));
            Queue.endUnsafe(queue);
          },
        }),
        Effect.forkScoped({ startImmediately: true }),
      );
    }),
  );

export class SendChatTurn extends Command.Service<SendChatTurn>()("chat/SendTurn", {
  args: {
    sessionId: Schema.NullOr(Schema.String),
    skill: Schema.NullOr(Schema.String),
    text: Schema.String,
    attachments: Schema.Array(Schema.String),
  },
  success: ChatAppMessage,
  stream: true,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const backend = yield* ChatTerminalBackend;

      return ({ sessionId, skill, text, attachments }) => {
        const base: ChatTurnRequest =
          sessionId !== null
            ? { action: "send", id: sessionId, text }
            : skill === null
              ? { action: "new", text }
              : { action: "new", skill, text };

        const command: ChatTurnRequest =
          attachments.length === 0 ? base : { ...base, attachments: [...attachments] };

        return turnStream(backend, command, sessionId);
      };
    }),
  );
}

export class ResolveApproval extends Command.Service<ResolveApproval>()("chat/ResolveApproval", {
  args: {
    sessionId: Schema.String,
    runId: Schema.String,
    decision: ApprovalDecision,
  },
  success: ChatAppMessage,
  stream: true,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const backend = yield* ChatTerminalBackend;

      return ({ sessionId, runId, decision }) =>
        Stream.unwrap(
          backend.decide(decision).pipe(
            Effect.match({
              onFailure: (error) =>
                Stream.make(ChatAppMessage.FailedTurn({ message: error.message, fatal: false })),
              onSuccess: (text) =>
                Stream.concat(
                  Stream.make(ChatAppMessage.ReceivedDiagnostic({ text })),
                  turnStream(backend, { action: "resume", runId }, sessionId),
                ),
            }),
          ),
        );
    }),
  );
}
