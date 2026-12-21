import { SessionList } from "@poppet/api/protocol";
import { Effect, Layer, Predicate, Schema, Stream } from "effect";
import { Command, Router, Subscription, UiSchema } from "effect/ui";
import { Html, HtmlSubscription } from "effect/ui/html";

import { DecideApproval } from "#src/approvals/approval-card";
import { LoadApprovals } from "#src/approvals/approval-inbox";
import { Login, SignIn } from "#src/auth/login";
import { WorkspaceCommandsLayer } from "#src/chat/commands";
import { Workspace } from "#src/chat/workspace";
import { Lists, LoadLists } from "#src/lists/lists";
import { AppRoute } from "#src/routes";
import { ChatApi, WebApiError } from "#src/services/chat-api";

class CheckSession extends Command.Service<CheckSession>()("app/CheckSession", {
  success: SessionList,
  error: WebApiError,
  mode: "switch",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ChatApi;

      return () => api.sessionList("chat");
    }),
  );
}

export const AppCommandsLayer = Layer.mergeAll(
  LoadLists.layer,
  CheckSession.layer,
  SignIn.layer,
  WorkspaceCommandsLayer,
  LoadApprovals.layer,
  DecideApproval.layer,
);

const AppPhase = UiSchema.TaggedEnum({
  Connecting: { error: Schema.String },
  SignedOut: { error: Schema.String },
  SignedIn: { initialList: SessionList },
});

const AppModel = Schema.Struct({
  route: AppRoute,
  visible: Schema.Boolean,
  phase: AppPhase,
});

const AppMessage = UiSchema.TaggedEnum({
  ChangedRoute: { route: AppRoute },
  ChangedVisibility: { visible: Schema.Boolean },
  RequestedConnect: {},
  Connected: { list: SessionList },
  ConnectFailed: { status: Schema.NullOr(Schema.Int), message: Schema.String },
  SignedIn: { list: SessionList },
  SignedOut: { error: Schema.String },
});

const checkSession = () =>
  CheckSession.make().pipe(
    Command.match({
      onSuccess: (list) => AppMessage.Connected({ list }),
      onFailure: (error) =>
        AppMessage.ConnectFailed({ status: error.status, message: error.message }),
    }),
  );

export const App = Html.component({
  name: "PoppetWebApp",
  props: Schema.Struct({ route: AppRoute }),
  model: AppModel,
  message: AppMessage,
}).make({
  init: ($) =>
    $.set({
      route: $.props.route,
      visible: true,
      phase: AppPhase.Connecting({ error: "" }),
    }).run(checkSession()),
  update: {
    ChangedRoute: ($, { route }) => $.evolve({ route }),
    ChangedVisibility: ($, { visible }) => $.evolve({ visible }),
    RequestedConnect: ($) => $.run(checkSession()),
    Connected: ($, { list }) => $.evolve({ phase: AppPhase.SignedIn({ initialList: list }) }),
    ConnectFailed: ($, { status, message }) =>
      status === 401
        ? $.evolve({ phase: AppPhase.SignedOut({ error: "" }) })
        : $.evolve({ phase: AppPhase.Connecting({ error: message }) }),
    SignedIn: ($, { list }) => $.evolve({ phase: AppPhase.SignedIn({ initialList: list }) }),
    SignedOut: ($, { error }) => $.evolve({ phase: AppPhase.SignedOut({ error }) }),
  },
  subscriptions: ({ model }) => [
    Router.subscription(AppRoute, model.route, (route) => AppMessage.ChangedRoute({ route })),
    HtmlSubscription.onVisibility((visible) => AppMessage.ChangedVisibility({ visible })),
    ...(AppPhase.is("Connecting")(model.phase) && model.visible
      ? [
          Subscription.make(
            "connect-poll",
            Stream.tick("5 seconds").pipe(Stream.as(AppMessage.RequestedConnect())),
          ),
        ]
      : []),
  ],
  view: (h, model) =>
    AppPhase.match(model.phase, {
      Connecting: ({ error }) =>
        h.main
          .class("grid min-h-dvh place-items-center p-6")
          .children(
            h.p("Connecting to Poppet…"),
            error
              ? [
                  h.p.class("text-[0.85rem] text-error").attr("role", "alert").children(error),
                  h.button
                    .attr("type", "button")
                    .on("click", AppMessage.RequestedConnect())
                    .children("Try connecting again"),
                ]
              : undefined,
          ),
      SignedOut: ({ error }) =>
        Login(h, {
          props: { initialError: error },
          onEmit: {
            SignedIn: ({ list }) => AppMessage.SignedIn({ list }),
          },
        }),
      SignedIn: ({ initialList }) =>
        Predicate.isTagged(model.route, "Lists")
          ? Lists(h, {})
          : Workspace(h, {
              props: { route: model.route, initialList },
              onEmit: {
                SignedOut: ({ error }) => AppMessage.SignedOut({ error }),
              },
            }),
    }),
});
