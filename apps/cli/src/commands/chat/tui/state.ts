import { stripVTControlCharacters } from "node:util";

import { Schema } from "effect";
import { UiSchema } from "effect/ui";

import { ParkedApproval } from "#src/commands/chat/approval";
import type { ApprovalDecision } from "#src/commands/chat/approval";
import { launchMascotExpressions } from "#src/commands/chat/mascot";
import { chatWelcomeCopy } from "#src/commands/chat/prompt";

export const cleanTerminalText = (text: string) =>
  // oxlint-disable-next-line no-control-regex
  stripVTControlCharacters(text.replaceAll(/\u001b\][\s\S]*?(?:\u0007|\u001b\\)/g, ""))
    .replaceAll(/\r\n?/g, "\n")
    // oxlint-disable-next-line no-control-regex
    .replaceAll(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "");

export const estimateDraftRows = (draft: string, width: number): number => {
  const inner = Math.max(1, width - 4);
  let rows = 0;

  for (const line of draft.split("\n")) {
    const lineWidth = Bun.stringWidth(line);
    rows += Math.max(1, Math.ceil(lineWidth / inner));
  }

  return Math.max(1, rows);
};

const MascotExpressionSchema = Schema.Literals([...launchMascotExpressions, "oops"]);

const ChatMessageKind = Schema.Literals([
  "Welcome",
  "Session",
  "You",
  "Poppet",
  "Thinking",
  "Info",
  "Error",
]);

const ChatMessageSchema = Schema.Struct({
  id: Schema.Number,
  kind: ChatMessageKind,
  text: Schema.String,
  streaming: Schema.Boolean,
});

export type ChatMessage = typeof ChatMessageSchema.Type;

const QueuedMessageSchema = Schema.Struct({
  text: Schema.String,
  attachments: Schema.Array(Schema.String),
});

export type QueuedMessage = typeof QueuedMessageSchema.Type;

const HistoryEntrySchema = Schema.Struct({
  role: Schema.Literals(["user", "assistant"]),
  text: Schema.String,
});

export type HistoryEntry = typeof HistoryEntrySchema.Type;

const PathEntrySchema = Schema.Struct({
  name: Schema.String,
  kind: Schema.Literals(["directory", "file"]),
});

const PathCompletionSchema = Schema.Struct({
  directory: Schema.String,
  entries: Schema.Array(PathEntrySchema),
});

const ChatPhaseSchema = Schema.Literals([
  "idle",
  "loading",
  "thinking",
  "responding",
  "waiting",
  "failed",
]);

export const ChatAppPropsSchema = Schema.Struct({
  sessionId: Schema.NullOr(Schema.String),
  skill: Schema.NullOr(Schema.String),
  color: Schema.Boolean,
  richColor: Schema.Boolean,
  expression: MascotExpressionSchema,
  initialWidth: Schema.Number,
  initialHeight: Schema.Number,
});

export type ChatAppProps = typeof ChatAppPropsSchema.Type;

export const ChatAppModelSchema = Schema.Struct({
  sessionId: Schema.NullOr(Schema.String),
  nextMessageId: Schema.Number,
  messages: Schema.Array(ChatMessageSchema),
  draft: Schema.String,
  cursor: Schema.Number,
  completionIndex: Schema.Number,
  dismissedCursor: Schema.NullOr(Schema.Number),
  skillNames: Schema.NullOr(Schema.Array(Schema.String)),
  pathCompletion: Schema.NullOr(PathCompletionSchema),
  history: Schema.Array(Schema.String),
  historyIndex: Schema.Number,
  savedDraft: Schema.String,
  attachments: Schema.Array(Schema.String),
  queue: Schema.Array(QueuedMessageSchema),
  active: Schema.NullOr(QueuedMessageSchema),
  paused: Schema.Boolean,
  approval: Schema.NullOr(ParkedApproval),
  phase: ChatPhaseSchema,
  activityFrame: Schema.Number,
  width: Schema.Number,
  height: Schema.Number,
});

export type ChatAppModel = typeof ChatAppModelSchema.Type;

export const ChatAppMessage = UiSchema.TaggedEnum({
  UpdatedDraft: { value: Schema.String },
  MovedCursor: { cursor: Schema.Number },
  SelectedCompletion: { index: Schema.Number },
  DismissedCompletion: {},
  AcceptedCompletion: {},
  LoadedSkillNames: { names: Schema.Array(Schema.String) },
  LoadedPathEntries: {
    directory: Schema.String,
    entries: Schema.Array(PathEntrySchema),
  },
  SubmittedDraft: { value: Schema.String },
  RecalledHistory: { direction: Schema.Literals([-1, 1]) },
  ScrolledTranscript: { delta: Schema.Number },
  FinishedScroll: {},
  Resized: { width: Schema.Number, height: Schema.Number },
  TickedActivity: {},
  LoadedHistory: {
    messages: Schema.Array(HistoryEntrySchema),
    approval: Schema.NullOr(ParkedApproval),
  },
  FailedHistory: {},
  AcknowledgedSession: { id: Schema.String },
  ReceivedReasoning: { text: Schema.String },
  ReceivedAnswer: { text: Schema.String },
  ReceivedDiagnostic: { text: Schema.String },
  CompletedTurn: {},
  ParkedTurn: { approval: ParkedApproval },
  FailedTurn: { message: Schema.String, fatal: Schema.Boolean },
  RequestedQuit: {},
});

export type ChatAppMessageType = typeof ChatAppMessage.Type;

export const initialModel = (props: ChatAppProps): ChatAppModel => {
  const messages: Array<ChatMessage> = [
    { id: 1, kind: "Welcome", text: chatWelcomeCopy, streaming: false },
  ];

  let nextMessageId = 2;

  if (props.sessionId !== null) {
    messages.push({
      id: nextMessageId++,
      kind: "Session",
      text: `Session: ${cleanTerminalText(props.sessionId)}`,
      streaming: false,
    });
  }

  return {
    sessionId: props.sessionId,
    nextMessageId,
    messages,
    draft: "",
    cursor: 0,
    completionIndex: 0,
    dismissedCursor: null,
    skillNames: null,
    pathCompletion: null,
    history: [],
    historyIndex: 0,
    savedDraft: "",
    attachments: [],
    queue: [],
    active: null,
    paused: false,
    approval: null,
    phase: props.sessionId !== null ? "loading" : "idle",
    activityFrame: 0,
    width: props.initialWidth,
    height: props.initialHeight,
  };
};

export const appendMessage = (
  model: ChatAppModel,
  kind: ChatMessage["kind"],
  text: string,
  streaming = false,
): Pick<ChatAppModel, "messages" | "nextMessageId"> => ({
  messages: [...model.messages, { id: model.nextMessageId, kind, text, streaming }],
  nextMessageId: model.nextMessageId + 1,
});

export const appendStreamed = (
  model: ChatAppModel,
  kind: "Poppet" | "Thinking",
  text: string,
): Pick<ChatAppModel, "messages" | "nextMessageId"> => {
  const cleaned = cleanTerminalText(text);
  const last = model.messages.at(-1);

  if (last !== undefined && last.kind === kind) {
    return {
      messages: [
        ...model.messages.slice(0, -1),
        { ...last, text: last.text + cleaned, streaming: kind === "Poppet" },
      ],
      nextMessageId: model.nextMessageId,
    };
  }

  return appendMessage(model, kind, cleaned, kind === "Poppet");
};

export const finishStreamingMessages = (messages: ReadonlyArray<ChatMessage>): Array<ChatMessage> =>
  messages.map((message) => (message.streaming ? { ...message, streaming: false } : message));

export const insertSessionMessage = (
  model: ChatAppModel,
  id: string,
): Pick<ChatAppModel, "messages" | "nextMessageId"> => {
  const entry: ChatMessage = {
    id: model.nextMessageId,
    kind: "Session",
    text: `Session: ${cleanTerminalText(id)}`,
    streaming: false,
  };

  const firstNonWelcome = model.messages.findIndex(({ kind }) => kind !== "Welcome");
  const next = [...model.messages];
  next.splice(firstNonWelcome < 0 ? next.length : firstNonWelcome, 0, entry);

  return {
    messages: next,
    nextMessageId: model.nextMessageId + 1,
  };
};

export interface TurnDispatch {
  readonly model: ChatAppModel;
  readonly turn: QueuedMessage | null;
}

export const dispatchNextTurn = (model: ChatAppModel): TurnDispatch => {
  if (model.phase !== "idle" || model.paused || model.queue.length === 0) {
    return { model, turn: null };
  }

  const [next, ...rest] = model.queue;

  if (next === undefined) {
    return { model, turn: null };
  }

  return {
    model: {
      ...model,
      ...appendMessage(model, "You", cleanTerminalText(next.text)),
      queue: rest,
      active: next,
      phase: "thinking",
      activityFrame: 0,
    },
    turn: next,
  };
};

export interface ApprovalAnswer {
  readonly runId: string;
  readonly decision: ApprovalDecision;
}

export interface DraftSubmissionResult {
  readonly model: ChatAppModel;
  readonly turn: QueuedMessage | null;
  readonly quit: boolean;
  readonly answer?: ApprovalAnswer;
}

const approvalCommands = {
  "/approve": { action: "approve", always: false },
  "/approve-always": { action: "approve", always: true },
  "/deny": { action: "deny", always: false },
} as const;

const isApprovalCommand = (command: string): command is keyof typeof approvalCommands =>
  Object.hasOwn(approvalCommands, command);

export const submitDraft = (model: ChatAppModel, value: string): DraftSubmissionResult => {
  const text = cleanTerminalText(value);
  const command = text.trim();

  if (command.length === 0) {
    return { model, turn: null, quit: false };
  }

  const history = [...model.history, text];

  const cleared: ChatAppModel = {
    ...model,
    dismissedCursor: null,
    completionIndex: 0,
    pathCompletion: null,
    history,
    historyIndex: history.length,
    savedDraft: "",
    draft: "",
  };

  if (command === "/exit") {
    return { model: cleared, turn: null, quit: true };
  }

  if (isApprovalCommand(command)) {
    const approval = cleared.phase === "waiting" ? cleared.approval : null;

    if (approval === null) {
      return {
        model: {
          ...cleared,
          ...appendMessage(cleared, "Info", "No action is waiting for approval."),
        },
        turn: null,
        quit: false,
      };
    }

    return {
      model: { ...cleared, approval: null, phase: "thinking", activityFrame: 0 },
      turn: null,
      quit: false,
      answer: {
        runId: approval.runId,
        decision: { id: approval.id, ...approvalCommands[command] },
      },
    };
  }

  const attach = /^\/attach\s+(.+)$/.exec(command);

  if (attach?.[1] !== undefined) {
    return {
      model: { ...cleared, attachments: [...cleared.attachments, attach[1]] },
      turn: null,
      quit: false,
    };
  }

  if (/^\/queue(?:\s|$)/.test(command)) {
    const remove = /^\/queue remove ([1-9]\d*)$/.exec(command);

    if (remove !== null && Number(remove[1]) <= cleared.queue.length) {
      const removeIndex = Number(remove[1]) - 1;

      return {
        model: {
          ...cleared,
          queue: cleared.queue.filter((_, index) => index !== removeIndex),
        },
        turn: null,
        quit: false,
      };
    }

    if (cleared.paused && (command === "/queue resume" || command === "/queue retry")) {
      const nextQueue =
        command === "/queue retry" && cleared.active !== null
          ? [cleared.active, ...cleared.queue]
          : cleared.queue;

      const dispatched = dispatchNextTurn({
        ...cleared,
        queue: nextQueue,
        paused: false,
        phase: "idle",
      });

      return { ...dispatched, quit: false };
    }

    return {
      model: {
        ...cleared,
        ...appendMessage(
          cleared,
          "Info",
          "Use /queue remove N for a queued message. After a failed turn, use /queue retry or /queue resume.",
        ),
      },
      turn: null,
      quit: false,
    };
  }

  const dispatched = dispatchNextTurn({
    ...cleared,
    queue: [...cleared.queue, { text, attachments: cleared.attachments }],
    attachments: [],
  });

  return { ...dispatched, quit: false };
};

export const recallHistory = (
  model: ChatAppModel,
  direction: -1 | 1,
): Pick<ChatAppModel, "savedDraft" | "historyIndex" | "draft"> => {
  const savedDraft = model.historyIndex === model.history.length ? model.draft : model.savedDraft;
  const historyIndex = Math.max(0, Math.min(model.history.length, model.historyIndex + direction));
  const draft = model.history[historyIndex] ?? savedDraft;

  return { savedDraft, historyIndex, draft };
};

export const applyLoadedHistory = (
  model: ChatAppModel,
  messages: ReadonlyArray<HistoryEntry>,
  approval: ParkedApproval | null,
): TurnDispatch => {
  const startId = model.nextMessageId;

  const historyMessages: Array<ChatMessage> = messages.map((entry, index) => ({
    id: startId + index,
    kind: entry.role === "user" ? "You" : "Poppet",
    text: cleanTerminalText(entry.text),
    streaming: false,
  }));

  return dispatchNextTurn({
    ...model,
    messages: [...model.messages, ...historyMessages],
    nextMessageId: startId + historyMessages.length,
    approval,
    phase: approval === null ? "idle" : "waiting",
  });
};
