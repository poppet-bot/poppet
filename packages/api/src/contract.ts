import { Schema } from "effect";
import { HttpApi, HttpApiEndpoint, HttpApiGroup, HttpApiSchema, OpenApi } from "effect/http-api";

import {
  ListBoard,
  ListUpdate,
  ChatSession,
  ChatSnapshot,
  EventsQuery,
  Decision,
  DecisionResult,
  InboxApproval,
  Login,
  MessagePage,
  MessagePageQuery,
  Ok,
  Receipt,
  RequestId,
  SessionId,
  SessionList,
  SessionSummary,
  SkillSummary,
  Upload,
  UploadQuery,
  StreamEvent,
  Submission,
} from "#src/protocol";

const message = Schema.String;

export class InvalidRequest extends Schema.Error<InvalidRequest>("InvalidRequest")(
  { code: Schema.Literal("invalid_request"), message },
  { httpApiStatus: 400, description: "The request is malformed or fails validation." },
) {}

export class Unauthorized extends Schema.Error<Unauthorized>("Unauthorized")(
  { code: Schema.Literals(["unauthorized", "incorrect_access_key"]), message },
  { httpApiStatus: 401, description: "Sign in first, or the access key is wrong." },
) {}

export class Forbidden extends Schema.Error<Forbidden>("Forbidden")(
  { code: Schema.Literal("forbidden"), message },
  { httpApiStatus: 403, description: "The Host, Origin, or fetch site is not allowed." },
) {}

export class NotFound extends Schema.Error<NotFound>("NotFound")(
  { code: Schema.Literal("not_found"), message },
  {
    httpApiStatus: 404,
    description: "The route, conversation, submission, or approval does not exist.",
  },
) {}

export class RequestTimeout extends Schema.Error<RequestTimeout>("RequestTimeout")(
  { code: Schema.Literal("request_timeout"), message },
  { httpApiStatus: 408, description: "The request body did not arrive in time." },
) {}

export class Conflict extends Schema.Error<Conflict>("Conflict")(
  {
    code: Schema.Literals([
      "lists_changed",
      "busy",
      "submission_conflict",
      "model_not_set",
      "upload_used",
    ]),
    message,
  },
  {
    httpApiStatus: 409,
    description:
      "The request conflicts with a newer list revision, a running reply, a reused submission ID, or missing configuration.",
  },
) {}

export class Gone extends Schema.Error<Gone>("Gone")(
  { code: Schema.Literal("upload_expired"), message },
  { httpApiStatus: 410, description: "An upload expired before a message used it." },
) {}

export class RequestTooLarge extends Schema.Error<RequestTooLarge>("RequestTooLarge")(
  { code: Schema.Literal("request_too_large"), message },
  { httpApiStatus: 413, description: "The request body is too large." },
) {}

export class UnsupportedMediaType extends Schema.Error<UnsupportedMediaType>(
  "UnsupportedMediaType",
)(
  { code: Schema.Literals(["unsupported_media_type", "unsupported_attachment"]), message },
  {
    httpApiStatus: 415,
    description: "The request body is not application/json, or an upload is not a supported file.",
  },
) {}

export class RateLimited extends Schema.Error<RateLimited>("RateLimited")(
  { code: Schema.Literal("rate_limited"), message },
  {
    httpApiStatus: 429,
    description: "Too many sign-in attempts, event streams, or active conversations.",
  },
) {}

export class Internal extends Schema.Error<Internal>("Internal")(
  { code: Schema.Literal("internal"), message },
  {
    httpApiStatus: 500,
    description: "Poppet could not complete the request. Check the worker logs.",
  },
) {}

const failures = [
  InvalidRequest,
  Unauthorized,
  Forbidden,
  NotFound,
  RequestTimeout,
  Conflict,
  Gone,
  RequestTooLarge,
  UnsupportedMediaType,
  RateLimited,
  Internal,
] as const;

export type ApiFailure = InstanceType<(typeof failures)[number]>;

export const classifyApiFailure = (cause: unknown) => {
  for (const Failure of failures) {
    if (cause instanceof Failure) {
      return {
        code: cause.code,
        message: cause.message,
        status: Schema.resolveAnnotations(Failure)?.httpApiStatus ?? 500,
      };
    }
  }

  return null;
};

// The listener can return these from any route before the route runs.
const listenerErrors = [
  InvalidRequest,
  Unauthorized,
  Forbidden,
  RequestTimeout,
  RequestTooLarge,
  UnsupportedMediaType,
  Internal,
] as const;

const sessionParams = { id: SessionId };
const requestParams = { id: RequestId };

export class ChatGroup extends HttpApiGroup.make("chat", { topLevel: true })
  .add(
    HttpApiEndpoint.get("lists", "/api/v1/lists", { success: ListBoard, error: listenerErrors }),
    HttpApiEndpoint.post("updateLists", "/api/v1/lists", {
      payload: ListUpdate,
      success: ListBoard,
      error: [...listenerErrors, Conflict],
    }),
    HttpApiEndpoint.get("sessions", "/api/v1/sessions", {
      success: Schema.Array(ChatSession),
      error: listenerErrors,
    }),
    HttpApiEndpoint.get("sessionList", "/api/v1/session-list", {
      query: { source: Schema.optional(Schema.String) },
      success: SessionList,
      error: listenerErrors,
    }),
    HttpApiEndpoint.get("skills", "/api/v1/skills", {
      success: Schema.Array(SkillSummary),
      error: listenerErrors,
    }),
    HttpApiEndpoint.post("submit", "/api/v1/submissions", {
      payload: Submission,
      success: Receipt.pipe(HttpApiSchema.status(202)),
      error: [...listenerErrors, NotFound, Conflict, Gone, RateLimited],
    }),
    HttpApiEndpoint.get("receipt", "/api/v1/submissions/:id", {
      params: requestParams,
      success: Receipt,
      error: [...listenerErrors, NotFound],
    }),
    HttpApiEndpoint.get("approvals", "/api/v1/approvals", {
      success: Schema.Array(InboxApproval),
      error: listenerErrors,
    }),
    HttpApiEndpoint.post("decide", "/api/v1/approvals/:id", {
      params: requestParams,
      payload: Decision,
      success: DecisionResult,
      error: [...listenerErrors, NotFound],
    }),
    HttpApiEndpoint.get("snapshot", "/api/v1/sessions/:id", {
      params: sessionParams,
      success: ChatSnapshot,
      error: [...listenerErrors, NotFound],
    }),
    HttpApiEndpoint.get("messages", "/api/v1/sessions/:id/messages", {
      params: sessionParams,
      query: MessagePageQuery,
      success: MessagePage,
      error: [...listenerErrors, NotFound],
    }),
    HttpApiEndpoint.get("summary", "/api/v1/sessions/:id/summary", {
      params: sessionParams,
      success: SessionSummary,
      error: [...listenerErrors, NotFound],
    }),
    HttpApiEndpoint.post("stop", "/api/v1/sessions/:id/stop", {
      params: sessionParams,
      success: Ok,
      error: listenerErrors,
    }),
    HttpApiEndpoint.delete("remove", "/api/v1/sessions/:id", {
      params: sessionParams,
      success: Ok,
      error: [...listenerErrors, NotFound, Conflict],
    }),
  )
  .annotateMerge(OpenApi.annotations({ title: "Chat" })) {}

// The listener handles sign-in and event streams itself, so these groups are documented but
// not served through HttpApi.
export class AuthGroup extends HttpApiGroup.make("auth", { topLevel: true })
  .add(
    HttpApiEndpoint.post("login", "/api/v1/login", {
      payload: Login,
      success: Ok,
      error: [...listenerErrors, RateLimited],
    }),
    HttpApiEndpoint.post("logout", "/api/v1/logout", { success: Ok, error: listenerErrors }),
  )
  .annotateMerge(OpenApi.annotations({ title: "Sign in" })) {}

// The listener reads upload bodies itself, within the attachment limits, so this group is
// documented but not served through HttpApi.
export class UploadsGroup extends HttpApiGroup.make("uploads", { topLevel: true })
  .add(
    HttpApiEndpoint.post("upload", "/api/v1/uploads", {
      query: UploadQuery,
      payload: Schema.Uint8Array.pipe(
        HttpApiSchema.asUint8Array({ contentType: "application/octet-stream" }),
      ),
      success: Upload.pipe(HttpApiSchema.status(201)),
      error: listenerErrors,
    }),
  )
  .annotateMerge(OpenApi.annotations({ title: "Uploads" })) {}

export class EventsGroup extends HttpApiGroup.make("events", { topLevel: true })
  .add(
    HttpApiEndpoint.get("events", "/api/v1/sessions/:id/events", {
      params: sessionParams,
      query: EventsQuery,
      headers: { "last-event-id": Schema.optional(Schema.String) },
      success: HttpApiSchema.StreamSse({
        events: Schema.Union([
          // Snapshots mode: unnamed events, each the whole conversation.
          Schema.Struct({ data: Schema.fromJsonString(ChatSnapshot) }),
          // Changes mode: events named after their type. The last event of each batch has an ID.
          Schema.Struct({
            event: Schema.String,
            id: Schema.optional(Schema.String),
            data: Schema.fromJsonString(StreamEvent),
          }),
        ]),
      }),
      error: [...listenerErrors, NotFound, RateLimited],
    }),
  )
  .annotateMerge(OpenApi.annotations({ title: "Events" })) {}

/** The complete Poppet HTTP API, as published in the OpenAPI document. */
export class Api extends HttpApi.make("poppet")
  .add(AuthGroup)
  .add(ChatGroup)
  .add(EventsGroup)
  .add(UploadsGroup)
  .annotate(HttpApi.ParseOptions, { onExcessProperty: "error" })
  .annotate(HttpApi.HeadersParseOptions, {})
  .annotateMerge(
    OpenApi.annotations({
      title: "Poppet API",
      description:
        "Chat with Poppet, follow replies, and decide approvals. Apps and integrations send Authorization: Bearer <token> with a token from `poppet api token create`. The bundled web app signs in with POST /api/v1/login instead, which sets an HttpOnly session cookie; cookie requests that are not GET must send an Origin header equal to the configured origin. Errors are JSON objects with a stable code and a readable message.",
    }),
  ) {}

/** The routes the listener serves through HttpApi. */
export class ServedApi extends HttpApi.make("poppet")
  .add(ChatGroup)
  .annotate(HttpApi.ParseOptions, { onExcessProperty: "error" })
  .annotate(HttpApi.HeadersParseOptions, {}) {}
