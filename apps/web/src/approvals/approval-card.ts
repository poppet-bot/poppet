import { ChatApproval, Decision, DecisionResult } from "@poppet/api/protocol";
import { Effect, Schema } from "effect";
import { Command, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import { ChatApi, WebApiError } from "#src/services/chat-api";

export class DecideApproval extends Command.Service<DecideApproval>()("approvals/Decide", {
  args: {
    approvalId: Schema.String,
    decision: Decision.fields.decision,
  },
  success: DecisionResult,
  error: WebApiError,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ChatApi;

      return ({ approvalId, decision }) => api.decide(approvalId, decision);
    }),
  );
}

const ApprovalCardMessage = UiSchema.TaggedEnum({
  ClickedDecide: { decision: Decision.fields.decision },
  Decided: {},
  Failed: { message: Schema.String },
});

export const ApprovalCardEvents = UiSchema.TaggedEnum({
  Decided: {},
});

export const ApprovalCard = Html.component({
  name: "ApprovalCard",
  props: Schema.Struct({ approval: ChatApproval }),
  model: Schema.Struct({ error: Schema.String }),
  message: ApprovalCardMessage,
  events: ApprovalCardEvents,
}).make({
  init: () => ({ error: "" }),
  update: {
    ClickedDecide: ($, { decision }) =>
      $.evolve({ error: "" }).run(
        DecideApproval.make({
          approvalId: $.props.approval.id,
          decision,
        }).pipe(
          Command.match({
            onSuccess: () => ApprovalCardMessage.Decided(),
            onFailure: (error) =>
              ApprovalCardMessage.Failed({
                message: error.message || "Could not save decision.",
              }),
          }),
        ),
      ),
    Decided: ($) => $.evolve({ error: "" }).emit(ApprovalCardEvents.Decided()),
    Failed: ($, { message }) => $.evolve({ error: message }),
  },
  view: (h, model) => {
    const { approval } = h.props;
    const sending = h.isRunning(DecideApproval);

    return h.article
      .class("mb-7 rounded-lg border border-control-border bg-surface p-4 wrap-anywhere")
      .children(
        h.h3.class("font-medium").children(approval.title),
        h.p(`Reason: ${approval.summary}`),
        approval.codeBlock
          ? [
              h.strong(approval.codeBlock.label),
              h.pre.class("overflow-auto").children(h.code(approval.codeBlock.content)),
            ]
          : undefined,
        approval.fields.map((field) =>
          h.div.key(field.label).children(h.strong(field.label), ` ${field.value}`),
        ),
        approval.args?.map((arg) => h.div.key(arg.key).children(`${arg.key} `, h.code(arg.value))),
        approval.details
          ? h.details.children(
              h.summary("Full request"),
              h.pre.class("overflow-auto").children(approval.details),
            )
          : undefined,
        approval.state === "pending"
          ? h.div.class("mt-3 flex gap-2").children(
              h.button
                .attr("type", "button")
                .disabled(sending)
                .on("click", ApprovalCardMessage.ClickedDecide({ decision: "approved" }))
                .children("Approve once"),
              h.button
                .attr("type", "button")
                .disabled(sending)
                .on("click", ApprovalCardMessage.ClickedDecide({ decision: "denied" }))
                .children("Deny"),
            )
          : h.p
              .attr("role", "status")
              .children(
                approval.state === "approved"
                  ? "Approved once"
                  : `${approval.state[0]?.toUpperCase() ?? ""}${approval.state.slice(1)}`,
                approval.actor ? ` by ${approval.actor}` : undefined,
              ),
        model.error ? h.p.attr("role", "alert").children(model.error) : undefined,
      );
  },
});
