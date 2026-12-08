import { Provider, invalidRequest, userAgent, verifyModel } from "@poppet/provider";
import type {
  HttpFetch,
  ModelDescription,
  ModelOperations as SelectedModelOperations,
  ProviderError,
  ProviderOperations,
} from "@poppet/provider";
import {
  createCatalogCache,
  credentialCacheKey,
  inferenceFailure,
  openAIClient,
  responsesModel,
} from "@poppet/provider/protocol";
import { Context, Effect, Layer, Schema } from "effect";

import { ChatGPTAuth } from "#src/auth/service";
import { chatGPTError, chatGPTReason, resource } from "#src/connection";

const ModelCatalog = Schema.Struct({
  models: Schema.Array(
    Schema.Struct({
      slug: Schema.NonEmptyString,
      display_name: Schema.NonEmptyString,
      visibility: Schema.String,
      input_modalities: Schema.optionalKey(Schema.Array(Schema.String)),
    }),
  ),
});

export type AvailableModel = (typeof ModelCatalog.Type.models)[number];

const catalogCache = createCatalogCache<AvailableModel>((model) => model.slug);

interface ModelOperations {
  readonly models: Effect.Effect<ReadonlyArray<AvailableModel>, ProviderError>;
  readonly verify: (model: string | null) => Effect.Effect<string, ProviderError>;
  readonly resolve: (model: string) => Effect.Effect<SelectedModelOperations, ProviderError>;
}

export class ChatGPTModel extends Context.Service<ChatGPTModel, ModelOperations>()(
  "poppet/ChatGPTModel",
) {}

export const makeChatGPTModel = (http: HttpFetch = fetch) =>
  Effect.gen(function* () {
    const auth = yield* ChatGPTAuth;

    const readCatalog = (requested?: string) =>
      Effect.gen(function* () {
        const token = yield* auth.accessToken;

        const load = Effect.gen(function* () {
          const client = yield* openAIClient({
            key: token,
            baseUrl: resource,
            http,
            headers: { "User-Agent": userAgent },
          });

          const body = yield* Effect.tryPromise({
            try: (signal) => client.get("/models", { signal }),
            catch: (cause) => inferenceFailure("openai-chatgpt", cause, chatGPTReason),
          });

          const catalog = yield* Schema.decodeUnknownEffect(ModelCatalog)(body).pipe(
            Effect.mapError(() =>
              chatGPTError("invalid-request", "OpenAI returned an unsupported model catalog."),
            ),
          );

          return catalog.models.filter((model) => model.visibility === "list");
        });

        return yield* catalogCache({
          http,
          key: credentialCacheKey("openai-chatgpt", token),
          load,
        })(requested);
      });

    const models = readCatalog();

    const selectedModel = (entry: AvailableModel) =>
      responsesModel(
        describeModel(entry),
        auth.accessToken.pipe(
          Effect.flatMap((token) =>
            openAIClient({
              key: token,
              baseUrl: resource,
              http,
              headers: { "User-Agent": userAgent },
            }),
          ),
        ),
        { classify: chatGPTReason },
      );

    const verify = (requestedModel: string | null) =>
      Effect.gen(function* () {
        const catalog = yield* models;

        const entry =
          requestedModel === null
            ? catalog[0]
            : catalog.find((model) => model.slug === requestedModel);

        if (!entry) {
          return yield* Effect.fail(
            chatGPTError("invalid-request", "Choose a model from poppet provider models."),
          );
        }

        yield* verifyModel(selectedModel(entry));
        yield* auth.recordVerification(entry.slug);

        return entry.slug;
      });

    const resolve = (model: string) =>
      Effect.gen(function* () {
        const catalog = yield* readCatalog(model);
        const entry = catalog.find((candidate) => candidate.slug === model);

        if (!entry) {
          return yield* Effect.fail(
            invalidRequest("openai-chatgpt", "Choose a model from the ChatGPT catalog."),
          );
        }

        return selectedModel(entry);
      });

    return { models, verify, resolve } satisfies ModelOperations;
  });

export const ChatGPTModelLive = Layer.effect(ChatGPTModel, makeChatGPTModel());

const describeModel = (model: AvailableModel): ModelDescription => ({
  provider: "openai-chatgpt",
  id: model.slug,
  name: model.display_name,
  capabilities: {
    tools: true,
    images: model.input_modalities?.includes("image") ?? false,
    generationSettings: [],
    contextWindow: null,
    maxOutputTokens: null,
  },
});

export const makeChatGPTProvider = (connection: ChatGPTModel["Service"]): ProviderOperations => ({
  id: "openai-chatgpt",
  models: connection.models.pipe(Effect.map((models) => models.map(describeModel))),
  resolve: connection.resolve,
});

export const ChatGPTProviderLive = Layer.effect(
  Provider,
  Effect.map(ChatGPTModel, makeChatGPTProvider),
).pipe(Layer.provide(ChatGPTModelLive));
