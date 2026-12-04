import { Html } from "effect/ui/html";

export const ComposerRef = Html.ref("Composer", "textarea");

export interface ComposerViewProps<Msg> {
  readonly draft: string;
  readonly waiting: boolean;
  readonly active: boolean;
  readonly pending: boolean;
  readonly sending: boolean;
  readonly sendDisabled: boolean;
  readonly atBottom: boolean;
  readonly error: string;
  readonly onDraftChange: (value: string) => Msg;
  readonly onSend: Msg;
  readonly onStop: Msg;
  readonly onForget: Msg;
  readonly onRecover: Msg;
  readonly onLatest: Msg;
}

const recoveryNotice = <Msg>(h: Html.H<Msg>, sending: boolean, onRecover: Msg, onForget: Msg) =>
  h.div
    .class(
      "mb-[0.7rem] flex items-center gap-[0.7rem] rounded-md bg-surface-raised p-[0.7rem] text-[0.8rem] mobile:flex-col mobile:items-stretch",
    )
    .children(
      h.span(
        "Delivery is unconfirmed. Recover to send or check the message without duplicating it. Forgetting recovery does not cancel a reply. Check history before resending.",
      ),
      h.button
        .attr("type", "button")
        .class("shrink-0")
        .disabled(sending)
        .on("click", onRecover)
        .children("Recover submission"),
      h.button
        .attr("type", "button")
        .class("shrink-0")
        .disabled(sending)
        .on("click", onForget)
        .children("Forget recovery"),
    );

export const composerView = <Msg>(h: Html.H<Msg>, props: ComposerViewProps<Msg>) =>
  h.div
    .class(
      "w-full max-w-[800px] self-center px-8 pt-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] mobile:px-[0.7rem]",
    )
    .children(
      props.atBottom
        ? undefined
        : h.button
            .attr("type", "button")
            .class("mx-auto mb-[0.6rem] block")
            .on("click", props.onLatest)
            .children("↓ Latest messages"),
      props.error
        ? h.p.class("text-[0.85rem] text-error").attr("role", "alert").children(props.error)
        : undefined,
      props.pending ? recoveryNotice(h, props.sending, props.onRecover, props.onForget) : undefined,
      h.form
        .class(
          "rounded-lg border border-control-border bg-surface p-[0.6rem] focus-within:border-accent",
        )
        .on("submit", props.onSend)
        .children(
          h.textarea
            .ref(ComposerRef)
            .class(
              "min-h-11 max-h-[30dvh] w-full resize-y border-0 bg-transparent p-1 text-inherit outline-none placeholder:text-muted placeholder:opacity-100 focus-visible:outline-none mobile:text-base",
            )
            .disabled(props.waiting)
            .attr("aria-label", "Message Poppet")
            .attr("placeholder", "Message Poppet…")
            .attr("rows", "2")
            .attr("maxlength", "32768")
            .value(props.draft)
            .on("input", ({ value }) => props.onDraftChange(value))
            .on(
              "keydown",
              (event) =>
                event.key === "Enter" && !event.shift && !event.composing
                  ? props.onSend
                  : undefined,
              { preventDefault: true },
            ),
          h.div
            .class("flex items-center justify-between gap-[0.8rem]")
            .children(
              h.small
                .class("text-[0.7rem] text-muted")
                .children(
                  props.waiting
                    ? "Waiting for this reply to continue…"
                    : props.active
                      ? "Draft your next message…"
                      : "Enter to send · Shift+Enter for a new line",
                ),
              props.active
                ? h.button.attr("type", "button").on("click", props.onStop).children("Stop reply")
                : h.button
                    .class(
                      "border-transparent bg-accent font-[650] text-navy hover:bg-accent-hover",
                    )
                    .attr("type", "submit")
                    .disabled(props.sendDisabled)
                    .children("Send ↑"),
            ),
        ),
    );
