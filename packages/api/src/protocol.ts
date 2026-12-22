import { Change, ListSnapshot } from "@poppet/lists/protocol";
import { Schema } from "effect";

export const ListBoard = Schema.Struct({
  ...ListSnapshot.fields,
  revision: Schema.String,
}).annotate({ identifier: "ListBoard" });

export type ListBoard = typeof ListBoard.Type;

export const ListUpdate = Schema.Struct({ revision: Schema.String, change: Change }).annotate({
  identifier: "ListUpdate",
});

export type ListUpdate = typeof ListUpdate.Type;

export const SessionId = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{1,128}$/));

export const RequestId = Schema.String.check(Schema.isPattern(/^[a-f0-9-]{36}$/));

export const ChatSession = Schema.Struct({
  id: Schema.String,
  title: Schema.NullOr(Schema.String),
  provider: Schema.String,
  model: Schema.String,
  updatedAt: Schema.Int,
}).annotate({ identifier: "ChatSession" });

export type ChatSession = typeof ChatSession.Type;

export const SessionList = Schema.Struct({
  sessions: Schema.Array(ChatSession),
  gateways: Schema.Array(Schema.String),
}).annotate({ identifier: "SessionList" });

export type SessionList = typeof SessionList.Type;

export const SkillSummary = Schema.Struct({
  name: Schema.String,
  /** The skill's heading and first paragraph, shortened. Empty if it has neither. */
  description: Schema.String,
}).annotate({ identifier: "SkillSummary" });

export type SkillSummary = typeof SkillSummary.Type;

export const Submission = Schema.Struct({
  id: RequestId,
  sessionId: Schema.NullOr(SessionId),
  text: Schema.String.check(
    Schema.isMinLength(1),
    Schema.isMaxLength(32_768),
    Schema.makeFilter((text) => text.trim().length > 0),
  ),
  /** Upload IDs from `POST /api/v1/uploads`, sent with the message as attachments. */
  attachments: Schema.optionalKey(Schema.Array(RequestId).check(Schema.isMaxLength(10))),
}).annotate({ identifier: "Submission" });

export type Submission = typeof Submission.Type;

export const Receipt = Schema.Struct({
  id: Schema.String,
  sessionId: Schema.String,
  status: Schema.Literals(["accepted", "completed", "failed", "interrupted"]),
  error: Schema.NullOr(Schema.String),
}).annotate({ identifier: "Receipt" });

export type Receipt = typeof Receipt.Type;

export const ApprovalState = Schema.Literals([
  "pending",
  "approved",
  "denied",
  "expired",
  "cancelled",
  "superseded",
]);

export const ChatApproval = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  summary: Schema.String,
  fields: Schema.Array(
    Schema.Struct({
      label: Schema.String,
      value: Schema.String,
      code: Schema.optionalKey(Schema.Boolean),
      inline: Schema.optionalKey(Schema.Boolean),
    }),
  ),
  codeBlock: Schema.optionalKey(
    Schema.Struct({
      label: Schema.String,
      language: Schema.String,
      content: Schema.String,
      truncated: Schema.Boolean,
    }),
  ),
  args: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({ key: Schema.String, value: Schema.String, truncated: Schema.Boolean }),
    ),
  ),
  details: Schema.optionalKey(Schema.String),
  state: ApprovalState,
  actor: Schema.NullOr(Schema.String),
}).annotate({ identifier: "ChatApproval" });

export type ChatApproval = typeof ChatApproval.Type;

export const InboxApproval = Schema.Struct({
  card: ChatApproval,
  conversation: Schema.String,
  action: Schema.String,
  expiresAt: Schema.Int,
}).annotate({ identifier: "InboxApproval" });

export type InboxApproval = typeof InboxApproval.Type;

export const Decision = Schema.Struct({
  decision: Schema.Literals(["approved", "denied"]),
}).annotate({ identifier: "Decision" });

export type Decision = typeof Decision.Type;

export const DecisionResult = Schema.Struct({ state: Schema.optionalKey(ApprovalState) }).annotate({
  identifier: "DecisionResult",
});

export type DecisionResult = typeof DecisionResult.Type;

export const AttachmentInfo = Schema.Struct({
  name: Schema.String,
  mediaType: Schema.String,
  size: Schema.Int,
}).annotate({ identifier: "AttachmentInfo" });

export const ChatMessage = Schema.Struct({
  id: Schema.Int,
  runId: Schema.NullOr(Schema.String),
  approvals: Schema.optionalKey(Schema.Array(ChatApproval)),
  /** The files sent with a user message. Their content is not included. */
  attachments: Schema.optionalKey(Schema.Array(AttachmentInfo)),
  role: Schema.Literals(["user", "assistant"]),
  text: Schema.String,
}).annotate({ identifier: "ChatMessage" });

export type ChatMessage = typeof ChatMessage.Type;

export const ChatSnapshot = Schema.Struct({
  session: ChatSession,
  messages: Schema.Array(ChatMessage),
  receipts: Schema.Array(Receipt),
  active: Schema.NullOr(
    Schema.Struct({ id: Schema.String, input: Schema.String, text: Schema.String }),
  ),
}).annotate({ identifier: "ChatSnapshot" });

export type ChatSnapshot = typeof ChatSnapshot.Type;

export const Login = Schema.Struct({
  key: Schema.String.check(Schema.isMinLength(32), Schema.isMaxLength(256)),
}).annotate({ identifier: "Login" });

export type Login = typeof Login.Type;

export const Ok = Schema.Struct({ ok: Schema.Literal(true) }).annotate({ identifier: "Ok" });

export const ErrorCode = Schema.Literals([
  "invalid_request",
  "unauthorized",
  "incorrect_access_key",
  "forbidden",
  "not_found",
  "request_timeout",
  "busy",
  "submission_conflict",
  "lists_changed",
  "model_not_set",
  "upload_used",
  "upload_expired",
  "unsupported_attachment",
  "request_too_large",
  "unsupported_media_type",
  "rate_limited",
  "internal",
]);

export type ErrorCode = typeof ErrorCode.Type;

export interface Failure {
  readonly code: ErrorCode;
  readonly message: string;
}

export const pageLimit = { fallback: 50, maximum: 200 } as const;

export const MessagePageQuery = Schema.Struct({
  before: Schema.optional(Schema.Int.check(Schema.isGreaterThan(0))),
  limit: Schema.optional(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: pageLimit.maximum })),
  ),
});

export type MessagePageQuery = typeof MessagePageQuery.Type;

export const MessagePage = Schema.Struct({
  /** Newest first. */
  messages: Schema.Array(ChatMessage),
  /** Pass as `before` to read older messages. Null when no older messages remain. */
  nextBefore: Schema.NullOr(Schema.Int),
}).annotate({ identifier: "MessagePage" });

export type MessagePage = typeof MessagePage.Type;

export const summaryTextLength = 500;

export const SessionSummary = Schema.Struct({
  session: ChatSession,
  latestReply: Schema.NullOr(
    Schema.Struct({ id: Schema.Int, text: Schema.String, truncated: Schema.Boolean }),
  ),
  pendingApproval: Schema.NullOr(ChatApproval),
  /** `waiting` means a reply is paused until someone decides `pendingApproval`. */
  reply: Schema.Literals(["idle", "running", "waiting"]),
  latestReceipt: Schema.NullOr(Receipt),
}).annotate({ identifier: "SessionSummary" });

export type SessionSummary = typeof SessionSummary.Type;

export const ActiveReply = Schema.NullOr(
  Schema.Struct({ id: Schema.String, input: Schema.String, text: Schema.String }),
).annotate({ identifier: "ActiveReply" });

export type ActiveReply = typeof ActiveReply.Type;

export const EventsQuery = Schema.Struct({
  /** `snapshots` (the default) resends the whole conversation. `changes` sends typed changes. */
  mode: Schema.optional(Schema.Literals(["snapshots", "changes"])),
});

/** The first event in changes mode: the newest page of messages and everything else current. */
export const StreamSnapshot = Schema.Struct({
  type: Schema.Literal("snapshot"),
  session: ChatSession,
  page: MessagePage,
  receipts: Schema.Array(Receipt),
  active: ActiveReply,
}).annotate({ identifier: "StreamSnapshot" });

/**
 * One change in changes mode. Applying a change twice has no further effect, so a client that
 * resumes from an earlier event ID can apply the repeated changes again.
 */
export const StreamEvent = Schema.Union([
  StreamSnapshot,
  Schema.Struct({ type: Schema.Literal("message"), message: ChatMessage }),
  // Replaces the card with the same ID in message `messageId`, or adds it after that message's cards.
  Schema.Struct({ type: Schema.Literal("approval"), messageId: Schema.Int, card: ChatApproval }),
  Schema.Struct({ type: Schema.Literal("receipt"), receipt: Receipt }),
  Schema.Struct({ type: Schema.Literal("active"), active: ActiveReply }),
  Schema.Struct({ type: Schema.Literal("session"), session: ChatSession }),
]).annotate({ identifier: "StreamEvent" });

export type StreamEvent = typeof StreamEvent.Type;

export const UploadQuery = Schema.Struct({
  /** The file name, used to recognise text files by extension. */
  name: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(255)),
});

export const Upload = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  mediaType: Schema.String,
  size: Schema.Int,
  /** Unix milliseconds after which an unused upload is removed. */
  expiresAt: Schema.Int,
}).annotate({ identifier: "Upload" });

export type Upload = typeof Upload.Type;
