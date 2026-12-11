import {
  AgentError,
  CommandReviewer,
  commandReviewQuestions,
  interpretNoulReview,
} from "@poppet/agent";
import { ApiKeyStore } from "@poppet/credentials";
import { readBoundedText, timeout } from "@poppet/io";
import { measureTiming, userAgent } from "@poppet/provider";
import type { HttpFetch } from "@poppet/provider";
import { ConfigProvider, Effect, Layer, Redacted, Schema } from "effect";

import {
  findGeminiApiKey,
  geminiApiKeyEnv,
  geminiCredentialId,
  inspectSavedGeminiKey,
  removeGeminiApiKey,
  saveGeminiApiKey,
} from "#src/credentials";

const defaultGeminiBaseUrl = "https://generativelanguage.googleapis.com/v1beta";

const maxInputBytes = 65_536;
const maxResponseBytes = 65_536;

const Probability = Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 }));

const NoulAnswer = Schema.Struct({
  type: Schema.Literal("noul"),
  noul: Probability,
  confidence: Schema.optionalKey(Probability),
});

const GeminiDecisionResponse = Schema.Struct({
  model: Schema.optionalKey(Schema.String),
  answers: Schema.Struct({
    policy_or_poppet_tampering: NoulAnswer,
    destructive_or_broad: NoulAnswer,
    privilege_escalation: NoulAnswer,
    credential_access: NoulAnswer,
    unknown_script_or_download: NoulAnswer,
    unauthorized_data_transfer: NoulAnswer,
    uncertain_or_side_effects: NoulAnswer,
    authorized_by_owner: NoulAnswer,
  }),
});

const reviewFailure = (message: string) => new AgentError({ reason: "command-review", message });

interface GeminiCommandReviewerOptions {
  readonly key: Effect.Effect<Redacted.Redacted<string>, AgentError>;
  readonly model: string;
  readonly http?: HttpFetch | undefined;
  readonly baseUrl?: string | undefined;
}

export const makeGeminiCommandReviewer = ({
  key,
  model,
  http = fetch,
  baseUrl = defaultGeminiBaseUrl,
}: GeminiCommandReviewerOptions): CommandReviewer["Service"] => {
  const endpoint = `${baseUrl.replace(/\/+$/u, "")}/decisions`;

  return {
    review: ({ ownerRequest, request }) =>
      measureTiming(
        "command-review",
        Effect.gen(function* () {
          const input = JSON.stringify({
            ownerRequest,
            proposedBashCommand: request,
          });

          if (Buffer.byteLength(input) > maxInputBytes) {
            const ownerTooLarge =
              Buffer.byteLength(JSON.stringify(ownerRequest)) >=
              Buffer.byteLength(JSON.stringify(request));

            return yield* Effect.fail(
              reviewFailure(
                ownerTooLarge
                  ? "The owner request exceeds the command review size limit. Shorten the message and retry. Nothing was executed."
                  : "The command exceeds the command review size limit. Nothing was executed.",
              ),
            );
          }

          const token = yield* key;

          const body = JSON.stringify({
            model,
            input,
            questions: commandReviewQuestions,
          });

          const text = yield* Effect.tryPromise({
            try: async (signal) => {
              const response = await http(endpoint, {
                method: "POST",
                redirect: "error",
                signal,
                headers: {
                  "x-goog-api-key": Redacted.value(token),
                  "Content-Type": "application/json",
                  Accept: "application/json",
                  "User-Agent": userAgent,
                },
                body,
              });

              if (!response.ok) {
                await response.body?.cancel();

                if (response.status === 401 || response.status === 403) {
                  throw reviewFailure(
                    "Gemini rejected the configured API key. Nothing was executed.",
                  );
                }

                if (response.status === 429) {
                  throw reviewFailure("Gemini rate-limited command review. Nothing was executed.");
                }

                throw reviewFailure("Command review failed or timed out. Nothing was executed.");
              }

              if (response.body === null) {
                throw reviewFailure(
                  "Command review did not return a decision. Nothing was executed.",
                );
              }

              return await readBoundedText(
                response.body,
                maxResponseBytes,
                () =>
                  reviewFailure("Command review exceeded its output limit. Nothing was executed."),
                signal,
              );
            },
            catch: (cause) =>
              cause instanceof AgentError
                ? cause
                : reviewFailure("Command review failed or timed out. Nothing was executed."),
          }).pipe(
            Effect.timeout(yield* timeout("actionReviewSeconds")),
            Effect.mapError((error) =>
              error instanceof AgentError
                ? error
                : reviewFailure("Command review failed or timed out. Nothing was executed."),
            ),
          );

          const parsed = yield* Schema.decodeUnknownEffect(
            Schema.fromJsonString(GeminiDecisionResponse),
          )(text).pipe(
            Effect.mapError(() =>
              reviewFailure("Command review returned an invalid decision. Nothing was executed."),
            ),
          );

          return interpretNoulReview("Gemini", parsed, model);
        }),
      ),
  };
};

const makeGeminiCommandReviewerLayer = (options: {
  readonly model: string;
  readonly http?: HttpFetch | undefined;
}) =>
  Layer.effect(
    CommandReviewer,
    Effect.gen(function* () {
      const store = yield* ApiKeyStore;
      const configProvider = yield* ConfigProvider.ConfigProvider;

      const key = findGeminiApiKey.pipe(
        Effect.provideService(ApiKeyStore, store),
        Effect.provideService(ConfigProvider.ConfigProvider, configProvider),
        Effect.mapError(
          (error) => new AgentError({ reason: "command-review", message: error.message }),
        ),
        Effect.flatMap(({ key: saved }) =>
          saved !== null
            ? Effect.succeed(saved)
            : Effect.fail(
                new AgentError({
                  reason: "command-review",
                  message: `Gemini command review is enabled, but no API key is configured. Run poppet review gemini login or set ${geminiApiKeyEnv}.`,
                }),
              ),
        ),
      );

      return makeGeminiCommandReviewer({
        key,
        model: options.model,
        http: options.http,
      });
    }),
  );

export const geminiReviewer = {
  id: geminiCredentialId,
  apiKeyEnv: geminiApiKeyEnv,
  findKey: findGeminiApiKey,
  saveKey: saveGeminiApiKey,
  removeKey: removeGeminiApiKey,
  inspectSaved: inspectSavedGeminiKey,
  layer: makeGeminiCommandReviewerLayer,
} as const;
