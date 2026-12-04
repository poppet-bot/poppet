import { SessionList } from "@poppet/api/protocol";
import { Effect, Schema } from "effect";
import { Command, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import { wordmark } from "#src/auth/wordmark";
import { ChatApi, WebApiError } from "#src/services/chat-api";

export class SignIn extends Command.Service<SignIn>()("auth/SignIn", {
  args: { key: Schema.String },
  success: SessionList,
  error: WebApiError,
  mode: "switch",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ChatApi;

      return ({ key }) =>
        Effect.gen(function* () {
          yield* api.login(key);

          return yield* api.sessionList("chat");
        });
    }),
  );
}

const LoginMessage = UiSchema.TaggedEnum({
  ChangedAccessKey: { value: Schema.String },
  Submitted: {},
  Succeeded: { list: SessionList },
  Failed: { message: Schema.String },
});

export const LoginEvents = UiSchema.TaggedEnum({
  SignedIn: { list: SessionList },
});

export const Login = Html.component({
  name: "Login",
  props: Schema.Struct({
    initialError: Schema.String,
  }),
  model: Schema.Struct({
    accessKey: Schema.String,
    error: Schema.String,
  }),
  message: LoginMessage,
  events: LoginEvents,
}).make({
  init: ($) => ({
    accessKey: "",
    error: $.props.initialError,
  }),
  update: {
    ChangedAccessKey: ($, { value }) => $.evolve({ accessKey: value }),
    Submitted: ($) => {
      if (!$.model.accessKey) {
        return $.model;
      }

      return $.evolve({ error: "" }).run(
        SignIn.make({ key: $.model.accessKey }).pipe(
          Command.match({
            onSuccess: (list) => LoginMessage.Succeeded({ list }),
            onFailure: (error) => LoginMessage.Failed({ message: error.message }),
          }),
        ),
      );
    },
    Succeeded: ($, { list }) =>
      $.evolve({ accessKey: "", error: "" }).emit(LoginEvents.SignedIn({ list })),
    Failed: ($, { message }) => $.evolve({ error: message }),
  },
  view: (h, model) => {
    const sending = h.isRunning(SignIn);

    return h.main.class("grid min-h-dvh place-items-center p-6").children(
      h.form
        .class("flex w-full max-w-[400px] flex-col gap-4")
        .on("submit", LoginMessage.Submitted())
        .children(
          wordmark(h),
          h.h1.class("mt-4 text-[1.375rem] leading-[1.3]").children("Sign in to Poppet"),
          h.p.class("text-muted").children("Enter the access key you set up on your Poppet host."),
          h.label.class("text-[0.85rem]").attr("for", "key").children("Access key"),
          h.input
            .class(
              "w-full rounded-md border border-line bg-surface p-[0.8rem] text-inherit mobile:text-base",
            )
            .attr("id", "key")
            .attr("type", "password")
            .attr("autocomplete", "current-password")
            .attr("required", "")
            .value(model.accessKey)
            .on("input", ({ value }) => LoginMessage.ChangedAccessKey({ value })),
          h.button
            .attr("type", "submit")
            .class("border-transparent bg-accent font-[650] text-navy hover:bg-accent-hover")
            .disabled(sending || !model.accessKey)
            .children("Sign in"),
          model.error
            ? h.p.class("text-[0.85rem] text-error").attr("role", "alert").children(model.error)
            : undefined,
        ),
    );
  },
});
