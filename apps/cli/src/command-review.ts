import { AgentError, CommandReviewer, makeJevCommandReviewer, reviewCommand } from "@poppet/agent";
import { commandReview } from "@poppet/config";
import {
  ApiKey,
  ApiKeyStore,
  environmentApiKey,
  findApiKey,
  readCredentialFile,
} from "@poppet/credentials";
import { ProviderError, ProviderId } from "@poppet/provider";
import type { HttpFetch } from "@poppet/provider";
import { ConfigProvider, Effect, Layer, Option, Schema } from "effect";

export const jevCredentialId = "jev";
export const jevApiKeyEnv = "POPPET_JEV_API_KEY";

const SavedKey = Schema.fromJsonString(
  Schema.Struct({ version: Schema.Literal(1), provider: ProviderId, key: ApiKey }),
);

export const makeCommandReviewerLive = (options?: {
  readonly http?: HttpFetch;
  readonly baseUrl?: string;
}) =>
  Layer.effect(
    CommandReviewer,
    Effect.gen(function* () {
      const settings = yield* commandReview;

      if (settings.provider === "model") {
        return {
          review: ({ model, run, ownerRequest, request }) =>
            reviewCommand(model, run, ownerRequest, request),
        };
      }

      const store = yield* ApiKeyStore;
      const configProvider = yield* ConfigProvider.ConfigProvider;

      const key = findApiKey(jevCredentialId, jevApiKeyEnv).pipe(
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
        model: settings.jev.model,
        http: options?.http,
        baseUrl: options?.baseUrl,
      });
    }),
  );

export const CommandReviewerLive = makeCommandReviewerLive();

export const inspectSavedJevKey = (directory: string) =>
  Effect.gen(function* () {
    const configured = yield* environmentApiKey(jevCredentialId, jevApiKeyEnv);

    if (Option.isSome(configured)) {
      return { connected: true, source: "local" as const };
    }

    const text = yield* Effect.tryPromise(() =>
      readCredentialFile(directory, `${jevCredentialId}.json`),
    );

    if (text === null) {
      return { connected: false, source: "saved" as const };
    }

    const saved = yield* Schema.decodeUnknownEffect(SavedKey, { onExcessProperty: "error" })(text);

    if (saved.provider !== jevCredentialId) {
      return yield* Effect.fail(
        new ProviderError({
          provider: jevCredentialId,
          reason: "authentication",
          message: "Invalid saved Jev API key file.",
        }),
      );
    }

    return { connected: true, source: "saved" as const };
  });
