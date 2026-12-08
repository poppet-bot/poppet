import { GatewayEnvironment, GatewayError, GatewayInput, parseSetupFlags } from "@poppet/gateway";
import type { GatewayRegistration } from "@poppet/gateway";
import { Effect, Redacted, Schema } from "effect";

import { DiscordSettings, discordSettingsLoader, saveDiscordSettings } from "#src/settings";
import { promptDiscordSetup } from "#src/setup";

const setupHelp =
  "setup --owner-id <id> --guild-id <id> --home-channel-id <id> [--bot-token <token>]";

export const discord = {
  id: "discord",
  name: "Discord",
  promptSetup: promptDiscordSetup,
  setupHelp,
  setup: (args) =>
    Effect.gen(function* () {
      const values = yield* parseSetupFlags(
        args,
        "discord",
        setupHelp,
        ["owner-id", "guild-id", "home-channel-id"],
        ["bot-token"],
      );

      const environment = yield* GatewayEnvironment;
      const input = yield* GatewayInput;
      const token = values["bot-token"] ?? Redacted.value(yield* input.readSecret);

      const settings = yield* Schema.decodeUnknownEffect(DiscordSettings)({
        ownerId: values["owner-id"],
        guildId: values["guild-id"],
        homeChannelId: values["home-channel-id"],
        token,
      }).pipe(
        Effect.mapError(
          () =>
            new GatewayError({
              reason: "configuration",
              message: "Use numeric Discord IDs and a nonempty bot token without whitespace.",
            }),
        ),
      );

      yield* saveDiscordSettings(environment.dataDirectory, settings);

      return "Discord settings saved. Restart the worker to apply them. Only the configured owner can invoke Poppet; channel members can read its replies.";
    }),
  load: discordSettingsLoader((settings) =>
    import("#src/adapter").then(({ discordAdapterLayer }) => discordAdapterLayer(settings)),
  ),
} satisfies GatewayRegistration;
