import {
  AgentLive,
  ChatSettingsLive,
  ChatSettings,
  ModelResolver,
  PageTransportLive,
  PagesLive,
  SkillsLive,
} from "@poppet/agent";
import { AppConfig, makeAppConfigLive } from "@poppet/config";
import { ApiKeyStoreLive } from "@poppet/credentials";
import { GatewayRepositoryLive, TaskDeliveriesLive } from "@poppet/gateway";
import { ListsLive } from "@poppet/lists";
import { MCPSignInsLive, makeMCPLive } from "@poppet/mcp";
import { LocalMemoryLive } from "@poppet/memory";
import {
  Provider,
  ProviderEnvironment,
  ProviderConnection,
  ProviderId,
  invalidRequest,
  ProviderError,
} from "@poppet/provider";
import type { ProviderRegistration } from "@poppet/provider";
import { SecretStore, SecretStoreLive } from "@poppet/secrets";
import { StoreLive } from "@poppet/store";
import { ChatTasksLive, TaskRepositoryLive, WorkerConnections } from "@poppet/tasks";
import { Context, Effect, Layer, Schema } from "effect";

import { BashLive, BashSecretsLive } from "#src/bash";
import { CommandReviewerLive } from "#src/command-review";
import { ExternalAgentToolsLive } from "#src/commands/mcp/tools";
import { createConnectionStatus } from "#src/connection-status";

export const findProvider = (
  id: ProviderId,
  registered: ReadonlyArray<ProviderRegistration>,
): Effect.Effect<ProviderRegistration, ProviderError> => {
  const provider = registered.find((entry) => entry.id === id);

  return provider === undefined
    ? Effect.fail(invalidRequest(id, `Unknown provider ${id}. Choose a registered provider.`))
    : Effect.succeed(provider);
};

export const runtimeLayers = (registered: ReadonlyArray<ProviderRegistration>) => {
  const first = registered[0];

  if (first === undefined) {
    throw new Error("Register at least one provider.");
  }

  const ids = new Set<ProviderId>();

  for (const entry of registered) {
    Schema.decodeUnknownSync(ProviderId)(entry.id);

    if (ids.has(entry.id)) {
      throw new Error(`Duplicate provider registration: ${entry.id}`);
    }

    ids.add(entry.id);
  }

  const config = makeAppConfigLive(first.id, [...ids]);
  const chatSettings = ChatSettingsLive.pipe(Layer.provide(config));

  const hostEnvironment = Layer.effect(
    ProviderEnvironment,
    Effect.gen(function* () {
      const settings = yield* AppConfig;

      return { applicationName: settings.applicationName, dataDirectory: settings.dataDirectory };
    }),
  );

  // SecretStore reads the 1Password token through keys that never consult secrets. The
  // fresh layer keeps providers from reusing this ApiKeyStore, which lacks readSecret.
  const secrets = SecretStoreLive.pipe(
    Layer.provide(Layer.fresh(ApiKeyStoreLive.pipe(Layer.provide(hostEnvironment)))),
    Layer.provide(config),
  );

  const environment = Layer.effect(
    ProviderEnvironment,
    Effect.gen(function* () {
      const settings = yield* AppConfig;
      const store = yield* SecretStore;

      return {
        applicationName: settings.applicationName,
        dataDirectory: settings.dataDirectory,
        readSecret: (provider: ProviderId) =>
          store
            .readApiKey(provider)
            .pipe(
              Effect.mapError(
                (error) =>
                  new ProviderError({ provider, reason: "authentication", message: error.message }),
              ),
            ),
      };
    }),
  );

  const selectedProvider = (id: ProviderId) =>
    Layer.unwrap(findProvider(id, registered).pipe(Effect.map((entry) => entry.layer))).pipe(
      Layer.provide(environment),
    );

  const store = StoreLive.pipe(Layer.provide(config));

  const lists = ListsLive.pipe(Layer.provide([store, config]));
  const memory = LocalMemoryLive.pipe(Layer.provide([store, config]));
  const skills = SkillsLive.pipe(Layer.provide(config));

  const tasks = Layer.mergeAll(TaskRepositoryLive, TaskDeliveriesLive).pipe(
    Layer.provideMerge(store),
    Layer.provideMerge(skills),
  );

  const connectionStatus = createConnectionStatus();

  const connections = Layer.effect(
    WorkerConnections,
    Effect.gen(function* () {
      const settings = yield* AppConfig;
      const store = yield* SecretStore;

      return {
        status: (id) =>
          Effect.scoped(
            ProviderConnection.use((connection) =>
              connection.status.pipe(
                Effect.flatMap((status) => connectionStatus.observe(id, status)),
              ),
            ).pipe(
              Effect.provide(selectedProvider(id)),
              Effect.provideService(AppConfig, settings),
              Effect.provideService(SecretStore, store),
            ),
          ).pipe(Effect.catch((error) => connectionStatus.fallback(id, error))),
      };
    }),
  ).pipe(Layer.provide([config, secrets]));

  const resolver = Layer.effect(
    ModelResolver,
    Effect.gen(function* () {
      const settings = yield* AppConfig;
      const store = yield* SecretStore;

      return {
        resolve: (providerId, modelId) =>
          Effect.gen(function* () {
            const context = yield* Layer.build(selectedProvider(providerId));

            yield* Context.get(context, ProviderConnection).status.pipe(
              Effect.flatMap((status) => connectionStatus.observe(providerId, status)),
              Effect.catch(() => Effect.void),
            );

            return yield* Context.get(context, Provider).resolve(modelId);
          }).pipe(
            Effect.provideService(AppConfig, settings),
            Effect.provideService(SecretStore, store),
          ),
      };
    }),
  ).pipe(Layer.provide([config, secrets]));

  const pages = PagesLive.pipe(Layer.provide([PageTransportLive, chatSettings]));

  const apiKeys = ApiKeyStoreLive.pipe(
    Layer.provide(environment),
    Layer.provide([config, secrets]),
  );

  const chatTasks = ChatTasksLive.pipe(Layer.provide([tasks, store, skills, chatSettings]));

  const mcpSignIns = MCPSignInsLive.pipe(Layer.provide(hostEnvironment), Layer.provide(config));

  const mcp = Layer.unwrap(
    ChatSettings.pipe(Effect.map(({ toolBytes }) => makeMCPLive(toolBytes))),
  ).pipe(Layer.provide([config, chatSettings, apiKeys, mcpSignIns, secrets]));

  const externalTools = ExternalAgentToolsLive.pipe(
    Layer.provideMerge(mcp),
    Layer.provide([config, chatSettings]),
  );

  const commandReviewer = CommandReviewerLive.pipe(Layer.provide([config, apiKeys]));

  const chat = AgentLive.pipe(
    Layer.provideMerge([
      store,
      skills,
      lists,
      memory,
      resolver,
      chatSettings,
      connections,
      pages,
      chatTasks,
      externalTools,
      BashLive,
      BashSecretsLive.pipe(Layer.provide(secrets)),
      commandReviewer,
    ]),
    Layer.provideMerge(config),
  );

  return {
    config,
    chatSettings,
    selectedProvider,
    store,
    lists,
    memory,
    tasks,
    skills,
    chat,
    connections,
    apiKeys,
    mcpSignIns,
    secrets,
    mcp,
    messagingStatus: GatewayRepositoryLive.pipe(
      Layer.provideMerge(store),
      Layer.provideMerge(config),
    ),
  };
};
