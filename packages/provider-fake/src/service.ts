import { Provider, ProviderConnection, ProviderError, invalidRequest } from "@poppet/provider";
import type {
  ModelDescription,
  ModelEvent,
  ModelOperations,
  ModelRequest,
  Output,
  ProviderId,
  ProviderOperations,
  ProviderRegistration,
} from "@poppet/provider";
import { Effect, Layer, Stream } from "effect";

import type { ScriptedErrorTurn, ScriptedResponseTurn, ScriptedTurn } from "#src/schema";

const defaultCapabilities: ModelDescription["capabilities"] = {
  tools: true,
  images: false,
  generationSettings: [],
  contextWindow: null,
  maxOutputTokens: null,
};

export const fakeModelDescription = (
  provider: ProviderId,
  id: string,
  capabilities?: Partial<ModelDescription["capabilities"]>,
): ModelDescription => ({
  provider,
  id,
  name: id,
  capabilities: {
    ...defaultCapabilities,
    ...capabilities,
  },
});

const isErrorTurn = (turn: ScriptedTurn): turn is ScriptedErrorTurn => "error" in turn;

export const turnToEvents = (
  turn: ScriptedResponseTurn,
  provider: ProviderId,
  model: string,
): ReadonlyArray<ModelEvent> => {
  const events: Array<ModelEvent> = [];

  for (const text of turn.reasoningDeltas ?? []) {
    events.push({ type: "reasoning-delta", text });
  }

  const textDeltas =
    turn.textDeltas !== undefined
      ? turn.textDeltas
      : turn.text !== undefined && turn.text.length > 0
        ? [turn.text]
        : [];

  for (const text of textDeltas) {
    events.push({ type: "text-delta", text });
  }

  const output: Array<Output> = turn.output ? [...turn.output] : [];

  if (!turn.output) {
    const combinedText = turn.text ?? (turn.textDeltas ? turn.textDeltas.join("") : undefined);

    if (combinedText !== undefined) {
      output.push({ type: "text", text: combinedText });
    }

    for (const call of turn.toolCalls ?? []) {
      output.push({
        type: "tool-call",
        callId: call.callId,
        name: call.name,
        namespace: call.namespace ?? null,
        arguments: call.arguments,
      });
    }
  }

  const finishReason =
    turn.finishReason ?? (output.some((part) => part.type === "tool-call") ? "tool-calls" : "stop");

  events.push({
    type: "completed",
    response: {
      output,
      continuation: {
        version: 1,
        provider,
        model,
        data: turn.continuationData ?? {},
      },
      finishReason,
      usage: turn.usage ?? null,
    },
  });

  return events;
};

const turnToStream = (
  turn: ScriptedTurn,
  provider: ProviderId,
  model: string,
): Stream.Stream<ModelEvent, ProviderError> => {
  if (isErrorTurn(turn)) {
    const prefix: Array<ModelEvent> = [
      ...(turn.reasoningDeltas ?? []).map((text) => ({ type: "reasoning-delta" as const, text })),
      ...(turn.textDeltas ?? []).map((text) => ({ type: "text-delta" as const, text })),
    ];

    const failure = new ProviderError({
      provider,
      reason: turn.error.reason,
      message: turn.error.message ?? `Fake provider failed with ${turn.error.reason}.`,
      status: turn.error.status,
      code: turn.error.code,
      requestId: turn.error.requestId,
    });

    return prefix.length > 0
      ? Stream.concat(Stream.fromIterable(prefix), Stream.fail(failure))
      : Stream.fail(failure);
  }

  return Stream.fromIterable(turnToEvents(turn, provider, model));
};

export interface FakeProviderOptions {
  readonly id?: ProviderId;
  readonly name?: string;
  readonly models?: ReadonlyArray<string>;
  readonly capabilities?: Partial<ModelDescription["capabilities"]>;
  readonly turns?: ReadonlyArray<ScriptedTurn>;
  readonly repeatLast?: boolean;
  readonly modelsEffect?: Effect.Effect<ReadonlyArray<ModelDescription>, ProviderError>;
  readonly resolveDescription?: (modelId: string) => ModelDescription;
  readonly forbidResolve?: string;
}

export interface FakeProvider {
  readonly id: ProviderId;
  readonly provider: ProviderOperations;
  readonly layer: Layer.Layer<Provider>;
  readonly requests: ReadonlyArray<ModelRequest>;
  readonly model: (modelId?: string) => ModelOperations;
  readonly resolve: (
    providerId: ProviderId,
    modelId: string,
  ) => Effect.Effect<ModelOperations, ProviderError>;
}

export const createFakeProvider = (options: FakeProviderOptions = {}): FakeProvider => {
  const id: ProviderId = options.id ?? "fake";
  const scriptName = options.name ?? id;
  const turns = options.turns ?? [];
  const repeatLast = options.repeatLast ?? false;
  const requests: Array<ModelRequest> = [];
  let cursor = 0;

  const catalog: ReadonlyArray<ModelDescription> = (options.models ?? ["fake-model"]).map((entry) =>
    fakeModelDescription(id, entry, options.capabilities),
  );

  const byId = new Map(catalog.map((entry) => [entry.id, entry]));

  const descriptionFor = (modelId: string): ModelDescription =>
    options.resolveDescription
      ? options.resolveDescription(modelId)
      : (byId.get(modelId) ?? fakeModelDescription(id, modelId, options.capabilities));

  const nextStream = (
    description: ModelDescription,
    request: ModelRequest,
  ): Stream.Stream<ModelEvent, ProviderError> =>
    Stream.suspend(() => {
      requests.push(request);

      const turn =
        cursor < turns.length
          ? turns[cursor++]
          : repeatLast && turns.length > 0
            ? turns.at(-1)
            : undefined;

      if (turn === undefined) {
        return Stream.fail(
          invalidRequest(
            description.provider,
            `Fake script "${scriptName}" exhausted after ${turns.length} ${turns.length === 1 ? "turn" : "turns"}.`,
          ),
        );
      }

      return turnToStream(turn, description.provider, description.id);
    });

  const model = (modelId = catalog[0]?.id ?? "fake-model"): ModelOperations => {
    const description = descriptionFor(modelId);

    return {
      description,
      stream: (request) => nextStream(description, request),
    };
  };

  const provider: ProviderOperations = {
    id,
    models: options.modelsEffect ?? Effect.succeed(catalog),
    resolve: (modelId) =>
      options.forbidResolve !== undefined
        ? Effect.die(options.forbidResolve)
        : Effect.succeed(model(modelId)),
  };

  return {
    id,
    provider,
    layer: Layer.succeed(Provider, provider),
    requests,
    model,
    resolve: (_providerId, modelId) => provider.resolve(modelId),
  };
};

export const fakeProviderRegistration = (
  options: FakeProviderOptions & {
    readonly displayName?: string;
    readonly defaultModel?: string;
  } = {},
) => {
  const fake = createFakeProvider(options);

  const defaultModel = options.defaultModel ?? options.models?.[0] ?? "fake-model";

  const registration: ProviderRegistration = {
    id: fake.id,
    name: options.displayName ?? "Fake",
    authentication: { apiKey: false, help: "Test-only scripted provider." },
    inspectSaved: () =>
      Effect.succeed({ connected: true, expiresAt: null, source: "local" as const }),
    layer: Layer.merge(
      fake.layer,
      Layer.succeed(ProviderConnection, {
        login: () => Effect.succeed("Connected to fake provider."),
        status: Effect.succeed({ connected: true, source: "local" }),
        logout: Effect.succeed("Disconnected from fake provider."),
        verify: (model) => Effect.succeed(model ?? defaultModel),
      }),
    ),
  };

  return { registration, fake };
};
