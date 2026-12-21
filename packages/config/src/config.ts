import { ProviderId } from "@poppet/provider";
import { Config, Context, Effect, Layer, Option, Schema } from "effect";

import {
  CommandReviewProvider,
  ConfigSourceLive,
  ConfigText,
  GatewayId,
  TaskApprovalPolicy,
  dataDirectory as configuredDataDirectory,
} from "#src/source";

export {
  CommandReviewProvider,
  ConfigIdentity,
  ConfigSource,
  ConfigSourceLive,
  dataDirectory,
  DiscordConfiguration,
  GatewayId,
  SlackConfiguration,
  TaskApprovalPolicy,
  readConfigFile,
  updateConfigFile,
} from "#src/source";

import { ClockTime, TimeZone } from "#src/quiet-hours";

export { QuietHours, quietHours, quietHoursEnd, TimeZone } from "#src/quiet-hours";

export const defaultReminderTime = Config.schema(ClockTime, "defaultReminderTime").pipe(
  Config.withDefault("09:00"),
);

export const gatewayPackages = Config.schema(
  Schema.fromJsonString(Schema.Array(ConfigText)),
  "gatewayPackages",
).pipe(Config.withDefault([]));

/** The gateway whose home conversation the worker uses when a task has no destination. */
export const homeGateway = Config.schema(GatewayId, "homeGateway").pipe(
  Config.option,
  Config.map(Option.getOrNull),
);

export const taskCatchUpMinutes = Config.schema(
  Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 1440 })),
  "catchUpMinutes",
).pipe(Config.withDefault(60));

export const taskApprovals = Config.schema(TaskApprovalPolicy, "taskApprovals").pipe(
  Config.withDefault("fail"),
);

export const defaultJevModel = "jev-latest";
export const defaultGeminiDecisionModel = "gemini-decision-1";

export type CommandReviewSettings = {
  readonly provider: CommandReviewProvider;
  readonly jev: {
    readonly model: string;
  };
  readonly gemini: {
    readonly model: string;
  };
};

export const commandReview = Config.all({
  provider: Config.schema(CommandReviewProvider, "commandReviewProvider").pipe(
    Config.withDefault("model" as const),
  ),
  jevModel: Config.schema(ConfigText, "commandReviewJevModel").pipe(
    Config.withDefault(defaultJevModel),
  ),
  geminiModel: Config.schema(ConfigText, "commandReviewGeminiModel").pipe(
    Config.withDefault(defaultGeminiDecisionModel),
  ),
}).pipe(
  Config.map(({ provider, jevModel, geminiModel }): CommandReviewSettings => ({
    provider,
    jev: { model: jevModel },
    gemini: { model: geminiModel },
  })),
);

/** The owner's IANA time zone, or null when unset. */
export const timeZone = Config.schema(TimeZone, "timeZone").pipe(
  Config.option,
  Config.map(Option.getOrNull),
);

export interface Settings {
  readonly applicationName: string;
  readonly dataDirectory: string;
  readonly provider: ProviderId;
  readonly providerSelected: boolean;
  readonly model: string | null;
}

export class AppConfig extends Context.Service<AppConfig, Settings>()("poppet/AppConfig") {}

export const loadConfig = (defaultProvider: ProviderId, providers: ReadonlyArray<ProviderId>) =>
  Effect.gen(function* () {
    const applicationName = yield* Config.schema(ConfigText, "applicationName").pipe(
      Config.withDefault("Poppet"),
    );

    const dataDirectory = yield* configuredDataDirectory;

    const selected = yield* Config.schema(
      ProviderId.check(
        Schema.makeFilter((id) => providers.includes(id) || "Choose a registered provider."),
      ),
      "provider",
    ).pipe(Config.option, Config.map(Option.getOrNull));

    const model = yield* Config.schema(ConfigText, "model").pipe(
      Config.option,
      Config.map(Option.getOrNull),
    );

    return {
      applicationName,
      dataDirectory,
      provider: selected ?? defaultProvider,
      providerSelected: selected !== null,
      model,
    } satisfies Settings;
  });

export const makeAppConfigLive = (
  defaultProvider: ProviderId,
  providers: ReadonlyArray<ProviderId>,
) =>
  Layer.effect(AppConfig, loadConfig(defaultProvider, providers)).pipe(
    Layer.provideMerge(ConfigSourceLive),
  );
