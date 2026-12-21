import { Api, classifyApiFailure } from "@poppet/api/contract";
import type { ApiFailure } from "@poppet/api/contract";
import { ChatSnapshot } from "@poppet/api/protocol";
import type {
  ListBoard,
  ListUpdate,
  Decision,
  DecisionResult,
  InboxApproval,
  Receipt,
  SessionList,
  Submission,
} from "@poppet/api/protocol";
import { Context, Effect, Layer, Match, Option, Predicate, Schema, Stream } from "effect";
import { Sse } from "effect/encoding";
import { FetchHttpClient, HttpClient, HttpClientError, HttpClientRequest } from "effect/http";
import { HttpApiClient } from "effect/http-api";
import { UiSchema } from "effect/ui";

const ConnectionLostMessage = "Connection lost. Check delivery before sending again.";

export class WebApiError extends Schema.Error<WebApiError>("WebApiError")({
  status: Schema.NullOr(Schema.Int),
  code: Schema.NullOr(Schema.String),
  message: Schema.String,
}) {}

export const SessionEvent = UiSchema.TaggedEnum({
  Snapshot: { snapshot: ChatSnapshot },
  Disconnected: {},
  Unauthorized: {},
  NotFound: { message: Schema.String },
});

export type SessionEvent = typeof SessionEvent.Type;

type RawApiError =
  | ApiFailure
  | HttpClientError.HttpClientError
  | Schema.SchemaError
  | Sse.Retry
  | Sse.SseError;

const FailureMessage = Schema.Struct({
  code: Schema.optionalKey(Schema.String),
  message: Schema.optionalKey(Schema.String),
});

const decodeFailureBody = Schema.decodeUnknownOption(FailureMessage);

const webError = (status: number | null, code: string | null, message: string) =>
  new WebApiError({ status, code, message });

const invalidRequestError = () => webError(400, "invalid_request", "Invalid request.");

const connectionLostError = () => webError(null, null, ConnectionLostMessage);

const readResponseFailure = (response: {
  readonly status: number;
  readonly json: Effect.Effect<unknown, HttpClientError.HttpClientError>;
}): Effect.Effect<WebApiError> =>
  response.json.pipe(
    Effect.map((body) =>
      Option.match(decodeFailureBody(body), {
        onNone: () => webError(response.status, null, `Request failed (HTTP ${response.status}).`),
        onSome: (value) =>
          webError(
            response.status,
            value.code ?? null,
            value.message || `Request failed (HTTP ${response.status}).`,
          ),
      }),
    ),
    Effect.catch(() =>
      Effect.succeed(webError(response.status, null, `Request failed (HTTP ${response.status}).`)),
    ),
  );

const toWebApiError = (error: RawApiError): Effect.Effect<WebApiError> => {
  const failure = classifyApiFailure(error);

  if (failure) {
    return Effect.succeed(new WebApiError(failure));
  }

  if (HttpClientError.isHttpClientError(error)) {
    return Match.value(error.reason).pipe(
      Match.tag("StatusCodeError", ({ response }) => readResponseFailure(response)),
      Match.tag("EncodeError", () => Effect.succeed(invalidRequestError())),
      Match.orElse(() => Effect.succeed(connectionLostError())),
    );
  }

  return Effect.succeed(
    Schema.isSchemaError(error) ? invalidRequestError() : connectionLostError(),
  );
};

const normalize = <A, E extends RawApiError, R>(
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, WebApiError, R> =>
  effect.pipe(Effect.catch((error) => Effect.flatMap(toWebApiError(error), Effect.fail)));

const emitEvent = (event: SessionEvent): Stream.Stream<SessionEvent> => Stream.make(event);

export interface ChatApiService {
  readonly login: (key: string) => Effect.Effect<void, WebApiError>;
  readonly logout: () => Effect.Effect<void, WebApiError>;
  readonly sessionList: (source: string) => Effect.Effect<SessionList, WebApiError>;
  readonly submit: (submission: Submission) => Effect.Effect<Receipt, WebApiError>;
  readonly receipt: (submissionId: string) => Effect.Effect<Receipt, WebApiError>;
  readonly lists: (update: ListUpdate | null) => Effect.Effect<ListBoard, WebApiError>;
  readonly approvals: () => Effect.Effect<ReadonlyArray<InboxApproval>, WebApiError>;
  readonly decide: (
    approvalId: string,
    decision: Decision["decision"],
  ) => Effect.Effect<DecisionResult, WebApiError>;
  readonly stop: (sessionId: string) => Effect.Effect<void, WebApiError>;
  readonly remove: (sessionId: string) => Effect.Effect<void, WebApiError>;
  readonly events: (sessionId: string) => Stream.Stream<SessionEvent>;
}

export class ChatApi extends Context.Service<ChatApi, ChatApiService>()("@poppet/web/ChatApi") {
  static readonly layerFromHttpClient = (baseUrl?: string) =>
    Layer.effect(
      ChatApi,
      Effect.gen(function* () {
        const http = yield* HttpClient.HttpClient;
        const client = yield* HttpApiClient.make(Api, { baseUrl });
        const eventsPrefix = baseUrl ?? "";

        const reconnectEvents = (sessionId: string): Stream.Stream<SessionEvent> =>
          Stream.concat(
            emitEvent(SessionEvent.Disconnected()),
            Stream.unwrap(Effect.sleep("2 seconds").pipe(Effect.as(connectEvents(sessionId)))),
          );

        const eventForError = (
          sessionId: string,
          apiError: WebApiError,
        ): Stream.Stream<SessionEvent> => {
          if (apiError.status === 401) {
            return emitEvent(SessionEvent.Unauthorized());
          }

          if (apiError.status === 404) {
            return emitEvent(SessionEvent.NotFound({ message: apiError.message }));
          }

          return reconnectEvents(sessionId);
        };

        const recoverStream = (
          sessionId: string,
          error: RawApiError,
        ): Effect.Effect<Stream.Stream<SessionEvent>> =>
          toWebApiError(error).pipe(Effect.map((apiError) => eventForError(sessionId, apiError)));

        const connectEvents = (sessionId: string): Stream.Stream<SessionEvent> =>
          Stream.unwrap(
            http
              .execute(
                HttpClientRequest.get(
                  `${eventsPrefix}/api/v1/sessions/${encodeURIComponent(sessionId)}/events?mode=snapshots`,
                ).pipe(HttpClientRequest.setHeader("accept", "text/event-stream")),
              )
              .pipe(
                Effect.flatMap((response) => {
                  if (response.status >= 200 && response.status < 300) {
                    return Effect.succeed(
                      response.stream.pipe(
                        Stream.decodeText(),
                        Stream.pipeThroughChannel(Sse.decodeDataSchema(ChatSnapshot)),
                        Stream.map((event): SessionEvent =>
                          SessionEvent.Snapshot({ snapshot: event.data }),
                        ),
                        Stream.concat(reconnectEvents(sessionId)),
                        Stream.catch((error) => Stream.unwrap(recoverStream(sessionId, error))),
                      ),
                    );
                  }

                  return readResponseFailure(response).pipe(
                    Effect.map((apiError) => eventForError(sessionId, apiError)),
                  );
                }),
                Effect.catch((error) => recoverStream(sessionId, error)),
              ),
          );

        return {
          login: (key) =>
            key.length < 32 || key.length > 256
              ? Effect.fail(
                  new WebApiError({
                    status: 400,
                    code: "invalid_request",
                    message: "Access key must be 32 to 256 characters.",
                  }),
                )
              : normalize(client.login({ payload: { key } }).pipe(Effect.asVoid)),
          logout: () => normalize(client.logout({}).pipe(Effect.asVoid)),
          sessionList: (source) => normalize(client.sessionList({ query: { source } })),
          submit: (submission) => normalize(client.submit({ payload: submission })),
          receipt: (submissionId) => normalize(client.receipt({ params: { id: submissionId } })),
          lists: (update) =>
            update
              ? normalize(client.updateLists({ payload: update }))
              : normalize(client.lists({})),
          approvals: () => normalize(client.approvals({})),
          decide: (approvalId, decision) =>
            normalize(client.decide({ params: { id: approvalId }, payload: { decision } })),
          stop: (sessionId) =>
            normalize(client.stop({ params: { id: sessionId } }).pipe(Effect.asVoid)),
          remove: (sessionId) =>
            normalize(client.remove({ params: { id: sessionId } }).pipe(Effect.asVoid)),
          events: (sessionId) => connectEvents(sessionId),
        };
      }),
    );

  static readonly layer = ChatApi.layerFromHttpClient(
    Predicate.isNotUndefined(globalThis.location) ? globalThis.location.origin : undefined,
  ).pipe(
    Layer.provide(FetchHttpClient.layer),
    Layer.provide(Layer.succeed(FetchHttpClient.RequestInit, { credentials: "same-origin" })),
  );
}
