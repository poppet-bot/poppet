import { escapeDisplayText } from "@poppet/io";
import { Data, Schema } from "effect";

import { AgentError } from "#src/errors";

export const ActionApproval = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("bash"),
    command: Schema.String,
    cwd: Schema.String,
    timeoutSeconds: Schema.Number,
    secrets: Schema.optionalKey(Schema.Array(Schema.String)),
    reason: Schema.String,
  }),
  Schema.Struct({
    kind: Schema.Literal("mcp"),
    invocation: Schema.String,
    target: Schema.String,
    effects: Schema.String,
    reason: Schema.String,
  }),
]);

export type ActionApproval = typeof ActionApproval.Type;

// Keep data on one line and prevent code-span breaks or invisible directional changes.
export const escapedApprovalJSON = (value: Schema.Json) =>
  escapeDisplayText(JSON.stringify(value), "json");

// Raised by a reviewed tool when the run should wait for the owner instead of blocking.
// The loop saves the approval and ends the run's stream; the call stays pending.
export class ParkRequest extends Data.TaggedError("ParkRequest")<{
  readonly approval: ActionApproval;
}> {}

export const ownerDenied = (kind: ActionApproval["kind"]) =>
  kind === "mcp"
    ? new AgentError({
        reason: "mcp-denied",
        message: "The owner did not approve this MCP action. Nothing was executed.",
      })
    : new AgentError({
        reason: "command-denied",
        message: "The owner did not approve this command. Nothing was executed.",
      });
