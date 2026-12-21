import { readBoundedText, timeout } from "@poppet/io";
import { measureTiming, userAgent } from "@poppet/provider";
import type { HttpFetch } from "@poppet/provider";
import { ConfigProvider, Effect, Layer, Redacted, Schema } from "effect";

import { commandReviewQuestions, interpretNoulReview } from "#src/approvals/noul-review";
import { AgentError } from "#src/errors";
import { CommandReviewer } from "#src/tools/bash";
import type { BashArguments } from "#src/tools/bash";

const maxInputBytes = 65_536;
const maxResponseBytes = 65_536;

export const NoulAnswer = Schema.Struct({
  type: Schema.Literal("noul"),
  noul: Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 })),
});

const reviewFailure = (message: string) =>
  new AgentError({ reason: "command-review", message: `${message} Nothing was executed.` });

const requestFailed = () => reviewFailure("Command review failed or timed out.");

interface NoulReviewInput {
  readonly ownerRequest: string;
  readonly proposedBashCommand: BashArguments;
}

/** How one provider's decision API differs from the shared review request. */
interface NoulReviewApi {
  readonly name: string;
  readonly endpoint: string;
  readonly answer: Schema.Codec<{ readonly noul: number }, unknown>;
  readonly authorize: (key: string) => Readonly<Record<string, string>>;
  readonly encodeInput: (
    input: NoulReviewInput,
  ) => { readonly input: string } | { readonly state: NoulReviewInput };
}

interface NoulReviewerOptions {
  readonly key: Effect.Effect<Redacted.Redacted<string>, AgentError>;
  readonly model: string;
  readonly http?: HttpFetch | undefined;
}

export const makeNoulReviewer = (
  api: NoulReviewApi,
  { key, model, http = fetch }: NoulReviewerOptions,
): CommandReviewer["Service"] => {
  const NoulResponse = Schema.Struct({
    model: Schema.optionalKey(Schema.String),
    answers: Schema.Struct({
      policy_or_poppet_tampering: api.answer,
      destructive_or_broad: api.answer,
      privilege_escalation: api.answer,
      credential_access: api.answer,
      unknown_script_or_download: api.answer,
      unauthorized_data_transfer: api.answer,
      uncertain_or_side_effects: api.answer,
      authorized_by_owner: api.answer,
    }),
  });

  return {
    review: ({ ownerRequest, request }) =>
      measureTiming(
        "command-review",
        Effect.gen(function* () {
          const input = { ownerRequest, proposedBashCommand: request };

          if (Buffer.byteLength(JSON.stringify(input)) > maxInputBytes) {
            const ownerTooLarge =
              Buffer.byteLength(JSON.stringify(ownerRequest)) >=
              Buffer.byteLength(JSON.stringify(request));

            return yield* Effect.fail(
              reviewFailure(
                ownerTooLarge
                  ? "The owner request exceeds the command review size limit. Shorten the message and retry."
                  : "The command exceeds the command review size limit.",
              ),
            );
          }

          const token = yield* key;

          const body = JSON.stringify({
            model,
            ...api.encodeInput(input),
            questions: commandReviewQuestions,
          });

          const text = yield* Effect.tryPromise({
            try: async (signal) => {
              const response = await http(api.endpoint, {
                method: "POST",
                redirect: "error",
                signal,
                headers: {
                  ...api.authorize(Redacted.value(token)),
                  "Content-Type": "application/json",
                  Accept: "application/json",
                  "User-Agent": userAgent,
                },
                body,
              });

              if (!response.ok) {
                await response.body?.cancel();

                if (response.status === 401 || response.status === 403) {
                  throw reviewFailure(`${api.name} rejected the configured API key.`);
                }

                if (response.status === 429) {
                  throw reviewFailure(`${api.name} rate-limited command review.`);
                }

                throw requestFailed();
              }

              if (response.body === null) {
                throw reviewFailure("Command review did not return a decision.");
              }

              return await readBoundedText(
                response.body,
                maxResponseBytes,
                () => reviewFailure("Command review exceeded its output limit."),
                signal,
              );
            },
            catch: (cause) => (cause instanceof AgentError ? cause : requestFailed()),
          }).pipe(
            Effect.timeout(yield* timeout("actionReviewSeconds")),
            Effect.mapError((error) => (error instanceof AgentError ? error : requestFailed())),
          );

          const parsed = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(NoulResponse))(
            text,
          ).pipe(
            Effect.mapError(() => reviewFailure("Command review returned an invalid decision.")),
          );

          return interpretNoulReview(api.name, parsed, model);
        }),
      ),
  };
};

/** Loads the API key on each review, so a login or logout applies to the next command. */
export const noulReviewerLayer = <R>(
  findKey: Effect.Effect<
    { readonly key: Redacted.Redacted<string> | null },
    { readonly message: string },
    R
  >,
  missingKey: string,
  make: (key: NoulReviewerOptions["key"]) => CommandReviewer["Service"],
) =>
  Layer.effect(
    CommandReviewer,
    Effect.gen(function* () {
      const context = yield* Effect.context<R>();
      const configProvider = yield* ConfigProvider.ConfigProvider;

      return make(
        findKey.pipe(
          Effect.provide(context),
          Effect.provideService(ConfigProvider.ConfigProvider, configProvider),
          Effect.mapError(
            (error) => new AgentError({ reason: "command-review", message: error.message }),
          ),
          Effect.flatMap(({ key }) =>
            key === null
              ? Effect.fail(new AgentError({ reason: "command-review", message: missingKey }))
              : Effect.succeed(key),
          ),
        ),
      );
    }),
  );
