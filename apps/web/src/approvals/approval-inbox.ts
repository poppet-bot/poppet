import { InboxApproval } from "@poppet/api/protocol";
import { Effect, Schema, Stream } from "effect";
import { Command, Subscription, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import { ApprovalCard } from "#src/approvals/approval-card";
import { ChatApi, WebApiError } from "#src/services/chat-api";

export class LoadApprovals extends Command.Service<LoadApprovals>()("approvals/Load", {
  success: Schema.Array(InboxApproval),
  error: WebApiError,
  mode: "switch",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ChatApi;

      return () => api.approvals();
    }),
  );
}

const ApprovalInboxMessage = UiSchema.TaggedEnum({
  RequestedRefresh: {},
  Loaded: { items: Schema.Array(InboxApproval) },
  Failed: { message: Schema.String },
  ClickedClose: {},
});

export const ApprovalInboxEvents = UiSchema.TaggedEnum({
  Closed: {},
});

const fetchApprovals = () =>
  LoadApprovals.make().pipe(
    Command.match({
      onSuccess: (items) => ApprovalInboxMessage.Loaded({ items }),
      onFailure: (error) =>
        ApprovalInboxMessage.Failed({
          message: error.message || "Could not load approvals.",
        }),
    }),
  );

export const ApprovalInbox = Html.component({
  name: "ApprovalInbox",
  model: Schema.Struct({
    items: Schema.NullOr(Schema.Array(InboxApproval)),
    error: Schema.String,
  }),
  message: ApprovalInboxMessage,
  events: ApprovalInboxEvents,
}).make({
  init: ($) => $.set({ items: null, error: "" }).run(fetchApprovals()),
  update: {
    RequestedRefresh: ($) => $.run(fetchApprovals()),
    Loaded: ($, { items }) => $.evolve({ items, error: "" }),
    Failed: ($, { message }) => $.evolve({ error: message }),
    ClickedClose: ($) => $.emit(ApprovalInboxEvents.Closed()),
  },
  subscriptions: () => [
    Subscription.make(
      "approval-poll",
      Stream.tick("5 seconds").pipe(Stream.as(ApprovalInboxMessage.RequestedRefresh())),
    ),
  ],
  view: (h, model) =>
    h.dialog
      .modal(true)
      .on("cancel", ApprovalInboxMessage.ClickedClose())
      .on("close", ApprovalInboxMessage.ClickedClose())
      .attr("aria-labelledby", "inbox-title")
      .class(
        "m-auto max-h-[85dvh] w-[min(95vw,42rem)] rounded-lg border border-line bg-surface-recessed p-5 text-cream backdrop:bg-navy/80",
      )
      .children(
        h.header
          .class("mb-4 flex items-center justify-between")
          .children(
            h.h2.attr("id", "inbox-title").class("text-lg font-semibold").children("Needs you"),
            h.button
              .attr("type", "button")
              .on("click", ApprovalInboxMessage.ClickedClose())
              .children("Close"),
          ),
        model.error ? h.p.attr("role", "alert").children(model.error) : undefined,
        !model.error && !model.items?.length
          ? h.p
              .attr("role", "status")
              .children(model.items ? "No pending approvals." : "Loading approvals…")
          : undefined,
        model.items?.map((item) =>
          h.details
            .key(item.card.id)
            .class("mb-2 rounded-md border border-line p-3")
            .children(
              h.summary
                .class("cursor-pointer wrap-anywhere")
                .children(
                  h.span.class("font-medium").children(item.conversation),
                  h.span.class("block truncate").children(item.action),
                  h.small
                    .class("text-muted")
                    .children(`Expires ${new Date(item.expiresAt).toLocaleString()}`),
                ),
              ApprovalCard(h, {
                key: item.card.id,
                props: { approval: item.card },
                onEmit: {
                  Decided: () => ApprovalInboxMessage.RequestedRefresh(),
                },
              }),
            ),
        ),
      ),
});
