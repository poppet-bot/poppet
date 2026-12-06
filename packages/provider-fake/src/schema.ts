import { Output, invalidRequest } from "@poppet/provider";
import type { ProviderId, ProviderError } from "@poppet/provider";
import { Effect, Schema } from "effect";

const Name = Schema.NonEmptyString.check(Schema.isPattern(/^[A-Za-z][A-Za-z0-9_]{0,63}$/));

export const ScriptedToolCall = Schema.Struct({
  callId: Schema.NonEmptyString,
  name: Name,
  namespace: Schema.optionalKey(Schema.NullOr(Name)),
  arguments: Schema.String,
});

export const ScriptedUsage = Schema.Struct({
  inputTokens: Schema.Natural,
  outputTokens: Schema.Natural,
});

export const ScriptedError = Schema.Struct({
  reason: Schema.Literals([
    "authentication",
    "permission",
    "quota",
    "rate-limit",
    "temporary",
    "invalid-request",
    "context-limit",
    "interrupted",
  ]),
  message: Schema.optionalKey(Schema.String),
  status: Schema.optionalKey(Schema.Int),
  code: Schema.optionalKey(Schema.String),
  requestId: Schema.optionalKey(Schema.String),
});

export const ScriptedErrorTurn = Schema.Struct({
  error: ScriptedError,
  textDeltas: Schema.optionalKey(Schema.Array(Schema.String)),
  reasoningDeltas: Schema.optionalKey(Schema.Array(Schema.String)),
});

export const ScriptedResponseTurn = Schema.Struct({
  text: Schema.optionalKey(Schema.String),
  textDeltas: Schema.optionalKey(Schema.Array(Schema.String)),
  reasoningDeltas: Schema.optionalKey(Schema.Array(Schema.String)),
  toolCalls: Schema.optionalKey(Schema.Array(ScriptedToolCall)),
  output: Schema.optionalKey(Schema.Array(Output)),
  finishReason: Schema.optionalKey(Schema.Literals(["stop", "tool-calls", "refusal"])),
  continuationData: Schema.optionalKey(Schema.JsonObject),
  usage: Schema.optionalKey(Schema.NullOr(ScriptedUsage)),
});

export const ScriptedTurn = Schema.Union([ScriptedErrorTurn, ScriptedResponseTurn]);

export const FakeScript = Schema.Struct({
  name: Schema.optionalKey(Schema.NonEmptyString),
  models: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
  turns: Schema.Array(ScriptedTurn),
  repeatLast: Schema.optionalKey(Schema.Boolean),
});

export type ScriptedToolCall = typeof ScriptedToolCall.Type;

export type ScriptedErrorTurn = typeof ScriptedErrorTurn.Type;

export type ScriptedResponseTurn = typeof ScriptedResponseTurn.Type;

export type ScriptedTurn = typeof ScriptedTurn.Type;

export type FakeScript = typeof FakeScript.Type;

export const parseFakeScript = (
  raw: string,
  label: string,
  provider: ProviderId = "fake",
): Effect.Effect<FakeScript, ProviderError> =>
  Schema.decodeUnknownEffect(Schema.fromJsonString(FakeScript), { onExcessProperty: "error" })(
    raw,
  ).pipe(
    Effect.mapError(() =>
      invalidRequest(
        provider,
        `Fake script "${label}" is not valid JSON or does not match the fake script schema.`,
      ),
    ),
  );
