import { AgentError, summarizeRequest } from "@poppet/agent";
import type { Approval } from "@poppet/store";
import { Effect, Schema } from "effect";

import { DecidedApproval, PendingApproval } from "#src/commands/approvals/approvals";

export const ParkedApproval = Schema.Struct({
  id: Schema.String,
  runId: Schema.String,
  kind: Schema.Literals(["bash", "mcp"]),
  summary: Schema.String,
  expiresAt: Schema.Number,
});

export type ParkedApproval = typeof ParkedApproval.Type;

export const ApprovalDecision = Schema.Struct({
  id: Schema.String,
  action: Schema.Literals(["approve", "deny"]),
  always: Schema.Boolean,
});

export type ApprovalDecision = typeof ApprovalDecision.Type;

export const terminalApprovalRequester = { surface: "cli" } as const;

export const parkedApproval = (approval: Approval): ParkedApproval => ({
  id: approval.id,
  runId: approval.runId,
  kind: approval.kind,
  summary: summarizeRequest(approval),
  expiresAt: approval.expiresAt,
});

const unreadable = (message: string) => () =>
  new AgentError({ reason: "invalid-request", message });

export const describeDecision = <A>(value: A) =>
  Schema.decodeUnknownEffect(DecidedApproval)(value).pipe(
    Effect.mapError(unreadable("Could not read the approval decision.")),
    Effect.map((decided) => {
      if (decided.state === "denied") {
        return "Denied. Nothing was executed.";
      }

      return decided.ruleSummary === undefined
        ? "Approved."
        : `Approved and saved rule: ${decided.ruleSummary}`;
    }),
  );

const SessionRuns = Schema.Struct({
  runs: Schema.Array(Schema.Struct({ id: Schema.String, status: Schema.String })),
});

export const waitingApproval = <I, P>(inspection: I, pending: P) =>
  Effect.gen(function* () {
    const { runs } = yield* Schema.decodeUnknownEffect(SessionRuns)(inspection).pipe(
      Effect.mapError(unreadable("Could not read the saved chat history.")),
    );

    const approvals = yield* Schema.decodeUnknownEffect(Schema.Array(PendingApproval))(
      pending,
    ).pipe(Effect.mapError(unreadable("Could not read the pending approvals.")));

    const running = new Set(runs.filter((run) => run.status === "running").map((run) => run.id));
    const match = approvals.find((approval) => running.has(approval.runId));

    return match === undefined
      ? null
      : ({
          id: match.id,
          runId: match.runId,
          kind: match.kind,
          summary: match.summary,
          expiresAt: match.expiresAt,
        } satisfies ParkedApproval);
  });
