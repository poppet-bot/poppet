import { timeout } from "@poppet/io";
import { outputText } from "@poppet/provider";
import type { ModelOperations } from "@poppet/provider";
import type { ApprovalRule, ApprovalRuleMatcher, Run, StoreError } from "@poppet/store";
import { Clock, Effect, Option, Schema, Stream } from "effect";

import { ParkRequest } from "#src/approvals/action-approval";
import { AgentError } from "#src/errors";
import { streamReply } from "#src/reply";
import type { FailurePolicy, ReviewableCall } from "#src/tools/agent-tool";
import { BoundedText } from "#src/tools/tool-schema";

export const BashReview = Schema.Struct({
  decision: Schema.Literals(["allow", "needs_approval", "deny"]),
  reason: BoundedText(1024),
});

export const MCPReview = Schema.Union([
  Schema.Struct({
    decision: Schema.Literals(["allow", "deny"]),
    reason: BashReview.fields.reason,
  }),
  Schema.Struct({
    decision: Schema.Literal("needs_approval"),
    reason: BashReview.fields.reason,
    target: BoundedText(1024),
    effects: BoundedText(1024),
  }),
]);

export const reviewAction = <A>(
  model: ModelOperations,
  run: Run,
  instructions: string,
  input: string,
  response: Schema.Decoder<A>,
  failureReason: "command-review" | "mcp-review",
) =>
  Effect.gen(function* () {
    const label = failureReason === "command-review" ? "Command review" : "MCP review";
    let bytes = 0;

    const last = yield* streamReply(
      model,
      {
        sessionId: run.sessionId,
        instructions,
        messages: [
          {
            role: "user",
            text: input,
          },
        ],
        tools: [],
        settings: model.description.capabilities.generationSettings.includes("maxOutputTokens")
          ? {
              toolChoice: "none",
              maxOutputTokens: Math.min(512, model.description.capabilities.maxOutputTokens ?? 512),
            }
          : { toolChoice: "none" },
      },
      run,
    ).pipe(
      Stream.tap((event) =>
        Effect.gen(function* () {
          if (event.type !== "text-delta") {
            return;
          }

          bytes += Buffer.byteLength(event.text);

          if (bytes > 4096) {
            return yield* Effect.fail(
              new AgentError({
                reason: failureReason,
                message: `${label} exceeded its output limit. Nothing was executed.`,
              }),
            );
          }
        }),
      ),
      Stream.runLast,
      Effect.timeout(yield* timeout("actionReviewSeconds")),
      Effect.mapError(
        () =>
          new AgentError({
            reason: failureReason,
            message: `${label} failed or timed out. Nothing was executed.`,
          }),
      ),
    );

    if (
      Option.isNone(last) ||
      last.value.type !== "completed" ||
      last.value.response.finishReason !== "stop" ||
      last.value.response.output.some((part) => part.type !== "text")
    ) {
      return yield* Effect.fail(
        new AgentError({
          reason: failureReason,
          message: `${label} did not return a decision. Nothing was executed.`,
        }),
      );
    }

    const text = outputText(last.value.response.output);

    return yield* Schema.decodeUnknownEffect(Schema.fromJsonString(response), {
      onExcessProperty: "error",
    })(text).pipe(
      Effect.mapError(
        () =>
          new AgentError({
            reason: failureReason,
            message: `${label} returned an invalid decision. Nothing was executed.`,
          }),
      ),
    );
  });

export const reviewedFailures: FailurePolicy = {
  reported: new Set(),
  uncertain: new Set(["agent:tool-uncertain"]),
  otherwise: "fatal",
  journalFatalReply: true,
};

export const authorizeReviewedAction = <
  R extends Parameters<Parameters<ReviewableCall["authorize"]>[0]>[0] & {
    readonly decision: "allow" | "deny" | "needs_approval";
    readonly reason: string;
  },
  Exec,
>(options: {
  readonly review: Effect.Effect<R, AgentError>;
  readonly record: Parameters<ReviewableCall["authorize"]>[0];
  readonly denyReason: "command-denied" | "mcp-denied";
  readonly denyMessage: (reason: string) => string;
  readonly approvalReason: "command-approval-required" | "mcp-approval-required";
  readonly approvalLabel: string;
  readonly origin: "interactive" | "scheduled";
  readonly hasUntrustedContent: () => boolean;
  readonly deriveRule: () => ApprovalRuleMatcher | null;
  readonly matchApprovalRule: (
    matcher: ApprovalRuleMatcher,
  ) => Effect.Effect<ApprovalRule | null, StoreError>;
  readonly buildApproval: (review: R) => ParkRequest["approval"];
  readonly requester: unknown;
  readonly execute: (approvedBy: "owner" | "reviewer") => Exec;
}) =>
  Effect.gen(function* () {
    const review = yield* options.review.pipe(
      Effect.tapError((error) =>
        options.record({ decision: "unavailable", reason: error.message }),
      ),
    );

    yield* options.record(review);

    if (review.decision === "deny") {
      return yield* Effect.fail(
        new AgentError({
          reason: options.denyReason,
          message: options.denyMessage(review.reason),
        }),
      );
    }

    if (review.decision === "needs_approval") {
      if (options.origin === "interactive" && !options.hasUntrustedContent()) {
        const matcher = options.deriveRule();
        const rule = matcher === null ? null : yield* options.matchApprovalRule(matcher);

        if (rule !== null) {
          yield* options.record(
            Object.assign({}, review, {
              approval: {
                decision: "approved",
                adapter: rule.createdBy.adapter,
                senderId: rule.createdBy.senderId,
                at: yield* Clock.currentTimeMillis,
                ruleId: rule.id,
              },
            }),
          );

          return { execute: options.execute("owner") };
        }
      }

      const approval = options.buildApproval(review);

      if (options.requester !== null) {
        return yield* new ParkRequest({ approval });
      }

      return yield* Effect.fail(
        new AgentError({
          reason: options.approvalReason,
          message: `${options.approvalLabel} needs approval: ${review.reason}. Nothing was executed. ${options.origin === "scheduled" ? "This occurrence has stopped." : "Retry in a messaging conversation that supports approvals."}`,
        }),
      );
    }

    return { execute: options.execute("reviewer") };
  });
