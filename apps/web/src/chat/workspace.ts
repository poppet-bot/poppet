import { ChatSession, ChatSnapshot, Receipt, SessionList, Submission } from "@poppet/api/protocol";
import { Effect, Layer, Option, Schema, Stream } from "effect";
import { Command, Component, Router, Subscription, UiSchema } from "effect/ui";
import { Html, HtmlCommand, HtmlSubscription } from "effect/ui/html";

import { ApprovalInbox } from "#src/approvals/approval-inbox";
import { ComposerRef, composerView } from "#src/chat/composer";
import { sidebarView } from "#src/chat/sidebar";
import { chatHeaderView, transcriptView } from "#src/chat/transcript";
import { AppRoute, sessionIdOf } from "#src/routes";
import {
  Confirm,
  PendingStorage,
  PendingStorageError,
  RequestIdGenerator,
} from "#src/services/browser";
import { ChatApi, SessionEvent, WebApiError } from "#src/services/chat-api";

const RejectedStatuses = new Set([400, 403, 404, 409, 413, 415, 429]);

export class LoadPending extends Command.Service<LoadPending>()("chat/LoadPending", {
  success: Schema.NullOr(Submission),
  error: PendingStorageError,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const storage = yield* PendingStorage;

      return () => storage.load().pipe(Effect.map(Option.getOrNull));
    }),
  );
}

export class SavePending extends Command.Service<SavePending>()("chat/SavePending", {
  args: { submission: Submission },
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const storage = yield* PendingStorage;

      return ({ submission }) => storage.save(submission);
    }),
  );
}

export class ClearPending extends Command.Service<ClearPending>()("chat/ClearPending") {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const storage = yield* PendingStorage;

      return () => storage.clear();
    }),
  );
}

export class PrepareSubmission extends Command.Service<PrepareSubmission>()(
  "chat/PrepareSubmission",
  {
    args: {
      sessionId: Schema.NullOr(Schema.String),
      text: Schema.String,
    },
    success: Submission,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const ids = yield* RequestIdGenerator;
      const storage = yield* PendingStorage;

      return ({ sessionId, text }) =>
        Effect.gen(function* () {
          const submission: Submission = { id: yield* ids.next(), sessionId, text };
          yield* storage.save(submission);

          return submission;
        });
    }),
  );
}

export class RefreshSessions extends Command.Service<RefreshSessions>()("chat/RefreshSessions", {
  args: { source: Schema.String },
  success: SessionList,
  error: WebApiError,
  mode: "switch",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ChatApi;

      return ({ source }) => api.sessionList(source);
    }),
  );
}

export class SignOut extends Command.Service<SignOut>()("chat/SignOut", {
  success: Schema.Void,
  error: WebApiError,
  mode: "switch",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ChatApi;
      const storage = yield* PendingStorage;

      return () =>
        api.logout().pipe(
          Effect.catchIf(
            (error) => error.status === 401,
            () => Effect.void,
          ),
          Effect.tap(() => storage.clear()),
        );
    }),
  );
}

export class SubmitSubmission extends Command.Service<SubmitSubmission>()("chat/SubmitSubmission", {
  args: { submission: Submission },
  success: Receipt,
  error: WebApiError,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ChatApi;

      return ({ submission }) => api.submit(submission);
    }),
  );
}

export class CheckReceipt extends Command.Service<CheckReceipt>()("chat/CheckReceipt", {
  args: { submissionId: Schema.String },
  success: Receipt,
  error: WebApiError,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ChatApi;

      return ({ submissionId }) => api.receipt(submissionId);
    }),
  );
}

export class StopReply extends Command.Service<StopReply>()("chat/StopReply", {
  args: { sessionId: Schema.String },
  success: Schema.Void,
  error: WebApiError,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ChatApi;

      return ({ sessionId }) => api.stop(sessionId);
    }),
  );
}

export class AskConfirmDelete extends Command.Service<AskConfirmDelete>()("chat/AskConfirmDelete", {
  args: { title: Schema.String },
  success: Schema.Boolean,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const confirm = yield* Confirm;

      return ({ title }) => confirm.ask(`Delete ${JSON.stringify(title)}? This cannot be undone.`);
    }),
  );
}

export class RemoveSession extends Command.Service<RemoveSession>()("chat/RemoveSession", {
  args: { sessionId: Schema.String },
  success: Schema.Void,
  error: WebApiError,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ChatApi;

      return ({ sessionId }) => api.remove(sessionId);
    }),
  );
}

export const WorkspaceCommandsLayer = Layer.mergeAll(
  LoadPending.layer,
  SavePending.layer,
  ClearPending.layer,
  PrepareSubmission.layer,
  RefreshSessions.layer,
  SignOut.layer,
  SubmitSubmission.layer,
  CheckReceipt.layer,
  StopReply.layer,
  AskConfirmDelete.layer,
  RemoveSession.layer,
);

const WorkspaceModel = Schema.Struct({
  sessions: Schema.Array(ChatSession),
  source: Schema.String,
  gateways: Schema.Array(Schema.String),
  route: AppRoute,
  snapshot: Schema.NullOr(ChatSnapshot),
  drafts: Schema.Record(Schema.String, Schema.String),
  pending: Schema.NullOr(Submission),
  sending: Schema.Boolean,
  removing: Schema.Boolean,
  error: Schema.String,
  refreshError: Schema.String,
  connected: Schema.Boolean,
  sidebar: Schema.Boolean,
  inbox: Schema.Boolean,
  atBottom: Schema.Boolean,
  visible: Schema.Boolean,
});

export const WorkspaceMessage = UiSchema.TaggedEnum({
  RestoredPending: { pending: Schema.NullOr(Submission) },
  RestorePendingFailed: { message: Schema.String },
  ChangedRoute: { route: AppRoute },
  ChangedVisibility: { visible: Schema.Boolean },
  ClickedSignOut: {},
  SignedOut: {},
  SignOutFailed: { message: Schema.String },
  RequestedRefresh: {},
  RefreshedSessions: { list: SessionList },
  RefreshFailed: { status: Schema.NullOr(Schema.Int), message: Schema.String },
  SelectedSource: { source: Schema.String },
  ClickedNewConversation: {},
  OpenedSidebar: {},
  ClosedSidebar: {},
  OpenedInbox: {},
  ClosedInbox: {},
  ChangedDraft: { value: Schema.String },
  ChangedAtBottom: { atBottom: Schema.Boolean },
  ClickedLatest: {},
  ClickedSend: {},
  PreparedSubmission: { submission: Submission },
  ClickedRecover: {},
  SubmissionSettled: { submission: Submission, receipt: Receipt },
  SubmissionFailed: { status: Schema.NullOr(Schema.Int), message: Schema.String },
  ClickedForget: {},
  ForgetFailed: { status: Schema.NullOr(Schema.Int), message: Schema.String },
  ClickedStop: {},
  StopFailed: { status: Schema.NullOr(Schema.Int), message: Schema.String },
  ClickedDelete: {},
  ConfirmedDelete: { sessionId: Schema.String, confirmed: Schema.Boolean },
  DeleteSucceeded: { sessionId: Schema.String },
  DeleteFailed: { status: Schema.NullOr(Schema.Int), message: Schema.String },
  ReceivedStreamEvent: { event: SessionEvent },
});

export const WorkspaceEvents = UiSchema.TaggedEnum({
  SignedOut: { error: Schema.String },
});

const focusComposer = () => HtmlCommand.focus(ComposerRef, () => Component.noop);

const settleDrafts = (
  drafts: Record<string, string>,
  submission: Submission,
): Record<string, string> => {
  const key = submission.sessionId ?? "new";

  return drafts[key] === submission.text ? { ...drafts, [key]: "" } : drafts;
};

const refreshCommand = (source: string) =>
  RefreshSessions.make({ source }).pipe(
    Command.match({
      onSuccess: (list) => WorkspaceMessage.RefreshedSessions({ list }),
      onFailure: (error) =>
        WorkspaceMessage.RefreshFailed({ status: error.status, message: error.message }),
    }),
  );

const submitCommand = (submission: Submission) =>
  SubmitSubmission.make({ submission }).pipe(
    Command.match({
      onSuccess: (receipt) => WorkspaceMessage.SubmissionSettled({ submission, receipt }),
      onFailure: (error) =>
        WorkspaceMessage.SubmissionFailed({ status: error.status, message: error.message }),
    }),
  );

export const Workspace = Html.component({
  name: "Workspace",
  props: Schema.Struct({
    route: AppRoute,
    initialList: SessionList,
  }),
  model: WorkspaceModel,
  message: WorkspaceMessage,
  events: WorkspaceEvents,
}).make({
  init: ($) =>
    $.set({
      sessions: $.props.initialList.sessions,
      source: "chat",
      gateways: $.props.initialList.gateways,
      route: $.props.route,
      snapshot: null,
      drafts: {},
      pending: null,
      sending: false,
      removing: false,
      error: "",
      refreshError: "",
      connected: false,
      sidebar: false,
      inbox: false,
      atBottom: true,
      visible: true,
    }).run(
      LoadPending.make().pipe(
        Command.match({
          onSuccess: (pending) => WorkspaceMessage.RestoredPending({ pending }),
          onFailure: (error) => WorkspaceMessage.RestorePendingFailed({ message: error.message }),
        }),
      ),
    ),
  update: {
    RestoredPending: ($, { pending }) => $.evolve({ pending }),
    RestorePendingFailed: ($, { message }) => $.evolve({ error: message }),
    ChangedRoute: ($, { route }) => {
      if (sessionIdOf($.model.route) === sessionIdOf(route)) {
        return $.model;
      }

      return $.evolve({
        route,
        sidebar: false,
        error: "",
        snapshot: null,
        connected: false,
        atBottom: true,
      }).run(focusComposer());
    },
    ChangedVisibility: ($, { visible }) => $.evolve({ visible }),
    ClickedSignOut: ($) =>
      $.evolve({ inbox: false }).run(
        SignOut.make().pipe(
          Command.match({
            onSuccess: () => WorkspaceMessage.SignedOut(),
            onFailure: (error) => WorkspaceMessage.SignOutFailed({ message: error.message }),
          }),
        ),
      ),
    SignedOut: ($) => $.emit(WorkspaceEvents.SignedOut({ error: "" })),
    SignOutFailed: ($, { message }) => $.evolve({ error: message }),
    RequestedRefresh: ($) => $.run(refreshCommand($.model.source)),
    RefreshedSessions: ($, { list }) => {
      if (
        $.model.source.startsWith("gateway:") &&
        !list.gateways.includes($.model.source.slice("gateway:".length))
      ) {
        return $.evolve({
          gateways: list.gateways,
          source: "chat",
          sessions: [],
        }).run(refreshCommand("chat"));
      }

      return $.evolve({
        gateways: list.gateways,
        sessions: list.sessions,
        refreshError: "",
      });
    },
    RefreshFailed: ($, { status, message }) =>
      status === 401
        ? $.emit(WorkspaceEvents.SignedOut({ error: "" }))
        : $.evolve({ refreshError: message }),
    SelectedSource: ($, { source }) =>
      $.model.source === source
        ? $.model
        : $.evolve({ source, sessions: [] }).run(refreshCommand(source)),
    ClickedNewConversation: ($) => {
      if ($.model.source === "chat") {
        return $.evolve({ sidebar: false, error: "" }).run(
          AppRoute.Home.push().pipe(Command.asNoop),
          focusComposer(),
        );
      }

      return $.evolve({
        sidebar: false,
        error: "",
        source: "chat",
        sessions: [],
      }).run(AppRoute.Home.push().pipe(Command.asNoop), focusComposer(), refreshCommand("chat"));
    },
    OpenedSidebar: ($) => $.evolve({ sidebar: true }),
    ClosedSidebar: ($) => $.evolve({ sidebar: false }),
    OpenedInbox: ($) => $.evolve({ inbox: true }),
    ClosedInbox: ($) => $.evolve({ inbox: false }),
    ChangedDraft: ($, { value }) => {
      const key = sessionIdOf($.model.route) ?? "new";

      return $.evolve({ drafts: { ...$.model.drafts, [key]: value } });
    },
    ChangedAtBottom: ($, { atBottom }) => $.evolve({ atBottom }),
    ClickedLatest: ($) => $.evolve({ atBottom: true }),
    ClickedSend: ($) => {
      const sessionId = sessionIdOf($.model.route);
      const draft = $.model.drafts[sessionId ?? "new"] ?? "";

      const waiting =
        !$.model.snapshot?.active &&
        $.model.snapshot?.receipts.some((receipt) => receipt.status === "accepted") === true;

      if (
        !draft.trim() ||
        $.model.sending ||
        $.model.pending !== null ||
        Boolean($.model.snapshot?.active) ||
        waiting ||
        (sessionId !== null && !$.model.connected)
      ) {
        return $.model;
      }

      return $.evolve({ sending: true, error: "" }).run(
        PrepareSubmission.make({ sessionId, text: draft }).pipe(
          Command.map((submission) => WorkspaceMessage.PreparedSubmission({ submission })),
        ),
      );
    },
    PreparedSubmission: ($, { submission }) =>
      $.evolve({ pending: submission }).run(submitCommand(submission)),
    ClickedRecover: ($) => {
      if (!$.model.pending || $.model.sending) {
        return $.model;
      }

      return $.evolve({ sending: true, error: "" }).run(
        SavePending.make({ submission: $.model.pending }),
        submitCommand($.model.pending),
      );
    },
    SubmissionSettled: ($, { submission, receipt }) => {
      const nextRoute = AppRoute.Chat({ params: { id: receipt.sessionId } });
      const changedSession = sessionIdOf($.model.route) !== receipt.sessionId;

      const base = {
        pending: null,
        sending: false,
        drafts: settleDrafts($.model.drafts, submission),
        error: receipt.error ?? "",
        atBottom: true,
        sidebar: false,
      };

      const step = changedSession
        ? $.evolve({ ...base, snapshot: null, connected: false, route: nextRoute })
        : $.evolve(base);

      return step.run(
        ClearPending.make(),
        AppRoute.Chat.push({ params: { id: receipt.sessionId } }).pipe(Command.asNoop),
        refreshCommand($.model.source),
      );
    },
    SubmissionFailed: ($, { status, message }) => {
      if (status === 401) {
        return $.emit(WorkspaceEvents.SignedOut({ error: message }));
      }

      if (status !== null && RejectedStatuses.has(status)) {
        return $.evolve({
          sending: false,
          pending: null,
          error: message,
        }).run(ClearPending.make());
      }

      return $.evolve({ sending: false, error: message });
    },
    ClickedForget: ($) => {
      if (!$.model.pending || $.model.sending) {
        return $.model;
      }

      const submission = $.model.pending;

      return $.evolve({ sending: true }).run(
        CheckReceipt.make({ submissionId: submission.id }).pipe(
          Command.match({
            onSuccess: (receipt) => WorkspaceMessage.SubmissionSettled({ submission, receipt }),
            onFailure: (error) =>
              WorkspaceMessage.ForgetFailed({ status: error.status, message: error.message }),
          }),
        ),
      );
    },
    ForgetFailed: ($, { status, message }) => {
      if (status === 401) {
        return $.emit(WorkspaceEvents.SignedOut({ error: message }));
      }

      if (status === 404) {
        return $.evolve({
          sending: false,
          pending: null,
          error:
            "Recovery cleared. The message may still arrive. Check history before sending it again.",
        }).run(ClearPending.make());
      }

      return $.evolve({ sending: false, error: message });
    },
    ClickedStop: ($) => {
      const sessionId = sessionIdOf($.model.route);

      if (!sessionId) {
        return $.model;
      }

      return $.run(
        StopReply.make({ sessionId }).pipe(
          Command.match({
            onSuccess: () => Component.noop,
            onFailure: (error) =>
              WorkspaceMessage.StopFailed({ status: error.status, message: error.message }),
          }),
        ),
      );
    },
    StopFailed: ($, { status, message }) =>
      status === 401
        ? $.emit(WorkspaceEvents.SignedOut({ error: message }))
        : $.evolve({ error: message }),
    ClickedDelete: ($) => {
      const sessionId = sessionIdOf($.model.route);

      if ($.model.removing || !sessionId || $.model.snapshot?.active) {
        return $.model;
      }

      const title = $.model.snapshot?.session.title ?? "this conversation";

      return $.evolve({ removing: true }).run(
        AskConfirmDelete.make({ title }).pipe(
          Command.map((confirmed) => WorkspaceMessage.ConfirmedDelete({ sessionId, confirmed })),
        ),
      );
    },
    ConfirmedDelete: ($, { sessionId, confirmed }) =>
      confirmed
        ? $.run(
            RemoveSession.make({ sessionId }).pipe(
              Command.match({
                onSuccess: () => WorkspaceMessage.DeleteSucceeded({ sessionId }),
                onFailure: (error) =>
                  WorkspaceMessage.DeleteFailed({ status: error.status, message: error.message }),
              }),
            ),
          )
        : $.evolve({ removing: false }),
    DeleteSucceeded: ($, { sessionId }) => {
      const { [sessionId]: _removed, ...drafts } = $.model.drafts;
      const sessions = $.model.sessions.filter((session) => session.id !== sessionId);
      const leaving = sessionIdOf($.model.route) === sessionId;
      const refresh = refreshCommand($.model.source);

      if (leaving) {
        return $.evolve({
          removing: false,
          drafts,
          sessions,
          error: "",
          route: AppRoute.Home(),
          snapshot: null,
          connected: false,
          sidebar: false,
        }).run(AppRoute.Home.push().pipe(Command.asNoop), refresh);
      }

      return $.evolve({
        removing: false,
        drafts,
        sessions,
        error: "",
      }).run(refresh);
    },
    DeleteFailed: ($, { status, message }) =>
      status === 401
        ? $.emit(WorkspaceEvents.SignedOut({ error: message }))
        : $.evolve({ removing: false, error: message }),
    ReceivedStreamEvent: ($, { event }) =>
      SessionEvent.match(event, {
        Snapshot: ({ snapshot }) => $.evolve({ snapshot, connected: true }),
        Disconnected: () => $.evolve({ connected: false }),
        Unauthorized: () => $.emit(WorkspaceEvents.SignedOut({ error: "" })),
        NotFound: ({ message }) => $.evolve({ connected: false, error: message }),
      }),
  },
  subscriptions: ({ model }) => {
    const sessionId = sessionIdOf(model.route);

    return [
      Router.subscription(AppRoute, model.route, (route) =>
        WorkspaceMessage.ChangedRoute({ route }),
      ),
      HtmlSubscription.onVisibility((visible) => WorkspaceMessage.ChangedVisibility({ visible })),
      ...(model.visible
        ? [
            Subscription.make(
              "session-poll",
              Stream.tick("5 seconds").pipe(Stream.as(WorkspaceMessage.RequestedRefresh())),
            ),
          ]
        : []),
      ...(sessionId !== null
        ? [
            Subscription.make("session-events", sessionId, () =>
              Stream.unwrap(
                ChatApi.useSync((api) =>
                  api
                    .events(sessionId)
                    .pipe(Stream.map((event) => WorkspaceMessage.ReceivedStreamEvent({ event }))),
                ),
              ),
            ),
          ]
        : []),
    ];
  },
  view: (h, model) => {
    const sessionId = sessionIdOf(model.route);
    const draft = model.drafts[sessionId ?? "new"] ?? "";
    const active = model.snapshot?.active ?? null;
    const error = model.error || model.refreshError;

    const waiting =
      !active && model.snapshot?.receipts.some((receipt) => receipt.status === "accepted") === true;

    return h.div.class("flex h-dvh overflow-hidden").children(
      ...sidebarView(h, {
        open: model.sidebar,
        source: model.source,
        gateways: model.gateways,
        sessions: model.sessions,
        sessionId,
        onNewConversation: WorkspaceMessage.ClickedNewConversation(),
        onOpenInbox: WorkspaceMessage.OpenedInbox(),
        onFilter: (source) => WorkspaceMessage.SelectedSource({ source }),
        onClose: WorkspaceMessage.ClosedSidebar(),
        onSignOut: WorkspaceMessage.ClickedSignOut(),
      }),
      model.inbox
        ? ApprovalInbox(h, {
            onEmit: {
              Closed: () => WorkspaceMessage.ClosedInbox(),
            },
          })
        : undefined,
      h.main.class("flex min-w-0 flex-1 flex-col").children(
        chatHeaderView(h, {
          session: model.snapshot?.session ?? null,
          reconnecting: sessionId !== null && !model.connected,
          deletable: model.connected && !active && !waiting,
          onOpenSidebar: WorkspaceMessage.OpenedSidebar(),
          onDelete: WorkspaceMessage.ClickedDelete(),
        }),
        transcriptView(h, {
          snapshot: model.snapshot,
          sessionId,
          atBottom: model.atBottom,
          onAtBottomChange: (atBottom) => WorkspaceMessage.ChangedAtBottom({ atBottom }),
        }),
        composerView(h, {
          draft,
          waiting,
          active: Boolean(active),
          pending: model.pending !== null,
          sending: model.sending,
          sendDisabled:
            waiting ||
            model.sending ||
            model.pending !== null ||
            !draft.trim() ||
            (sessionId !== null && !model.connected),
          atBottom: model.atBottom,
          error,
          onDraftChange: (value) => WorkspaceMessage.ChangedDraft({ value }),
          onSend: WorkspaceMessage.ClickedSend(),
          onStop: WorkspaceMessage.ClickedStop(),
          onRecover: WorkspaceMessage.ClickedRecover(),
          onForget: WorkspaceMessage.ClickedForget(),
          onLatest: WorkspaceMessage.ClickedLatest(),
        }),
      ),
    );
  },
});
