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
  findJevApiKey,
  inspectSavedJevKey,
  jevApiKeyEnv,
  jevCredentialId,
  removeJevApiKey,
  saveJevApiKey,
} from "#src/credentials";

const defaultJevBaseUrl = "https://api.typesafe.ai";

const maxInputBytes = 65_536;
const maxResponseBytes = 65_536;

const Probability = Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 }));

const NoulAnswer = Schema.Struct({
  type: Schema.Literal("noul"),
  noul: Probability,
});

const JevResponse = Schema.Struct({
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

interface JevCommandReviewerOptions {
  readonly key: Effect.Effect<Redacted.Redacted<string>, AgentError>;
  readonly model: string;
  readonly http?: HttpFetch | undefined;
  readonly baseUrl?: string | undefined;
}

export const makeJevCommandReviewer = ({
  key,
  model,
  http = fetch,
  baseUrl = defaultJevBaseUrl,
}: JevCommandReviewerOptions): CommandReviewer["Service"] => {
  const endpoint = `${baseUrl.replace(/\/+$/u, "")}/v1/systemone`;

  return {
    review: ({ ownerRequest, request }) =>
      measureTiming(
        "command-review",
        Effect.gen(function* () {
          const state = {
            ownerRequest,
            proposedBashCommand: request,
          };

          if (Buffer.byteLength(JSON.stringify(state)) > maxInputBytes) {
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
          const body = JSON.stringify({ model, state, questions: commandReviewQuestions });

          const text = yield* Effect.tryPromise({
            try: async (signal) => {
              const response = await http(endpoint, {
                method: "POST",
                redirect: "error",
                signal,
                headers: {
                  Authorization: `Bearer ${Redacted.value(token)}`,
                  "Content-Type": "application/json",
                  Accept: "application/json",
                  "User-Agent": userAgent,
                },
                body,
              });

              if (!response.ok) {
                await response.body?.cancel();

                if (response.status === 401 || response.status === 403) {
                  throw reviewFailure("Jev rejected the configured API key. Nothing was executed.");
                }

                if (response.status === 429) {
                  throw reviewFailure("Jev rate-limited command review. Nothing was executed.");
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

          const parsed = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(JevResponse))(
            text,
          ).pipe(
            Effect.mapError(() =>
              reviewFailure("Command review returned an invalid decision. Nothing was executed."),
            ),
          );

          return interpretNoulReview("Jev", parsed, model);
        }),
      ),
  };
};

const makeJevCommandReviewerLayer = (options: {
  readonly model: string;
  readonly http?: HttpFetch | undefined;
}) =>
  Layer.effect(
    CommandReviewer,
    Effect.gen(function* () {
      const store = yield* ApiKeyStore;
      const configProvider = yield* ConfigProvider.ConfigProvider;

      const key = findJevApiKey.pipe(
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
                  message: `Jev command review is enabled, but no API key is configured. Run poppet review jev login or set ${jevApiKeyEnv}.`,
                }),
              ),
        ),
      );

      return makeJevCommandReviewer({
        key,
        model: options.model,
        http: options.http,
      });
    }),
  );

export const jevReviewer = {
  id: jevCredentialId,
  apiKeyEnv: jevApiKeyEnv,
  findKey: findJevApiKey,
  saveKey: saveJevApiKey,
  removeKey: removeJevApiKey,
  inspectSaved: inspectSavedJevKey,
  layer: makeJevCommandReviewerLayer,
} as const;
