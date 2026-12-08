import { describe, expect, test } from "bun:test";
import { mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { GatewayEnvironment, GatewayInput } from "@poppet/gateway";
import { Effect, Redacted } from "effect";

import { discord } from "#src/registration";
import { loadDiscordSettings, saveDiscordSettings } from "#src/settings";

const noSecretInput = { readSecret: Effect.die("Unexpected stdin secret read") };

const settings = {
  ownerId: "200",
  guildId: "300",
  homeChannelId: "400",
  token: Redacted.make("discord-secret"),
};

describe.concurrent("settings.ts", () => {
  test("when Discord setup receives valid settings, saves them privately without network access or token disclosure", async () => {
    const directory = await mkdtemp(join(tmpdir(), "poppet-discord-"));

    try {
      expect(await Effect.runPromise(loadDiscordSettings(directory))).toBeNull();

      const message = await Effect.runPromise(
        discord
          .setup([
            "setup",
            "--owner-id",
            "200",
            "--guild-id",
            "300",
            "--home-channel-id",
            "400",
            "--bot-token",
            "discord-secret",
          ])
          .pipe(
            Effect.provideService(GatewayEnvironment, { dataDirectory: directory }),
            Effect.provideService(GatewayInput, noSecretInput),
          ),
      );

      expect(message).not.toContain(Redacted.value(settings.token));
      expect((await stat(join(directory, "channels/discord.json"))).mode & 0o777).toBe(0o600);
      const loaded = await Effect.runPromise(loadDiscordSettings(directory));
      expect(loaded).toEqual(settings);
      expect(loaded && Redacted.value(loaded.token)).toBe("discord-secret");
      expect(JSON.stringify(loaded)).not.toContain("discord-secret");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("when --bot-token is omitted, reads the Discord token from GatewayInput.readSecret", async () => {
    const directory = await mkdtemp(join(tmpdir(), "poppet-discord-stdin-"));

    try {
      await Effect.runPromise(
        discord
          .setup(["setup", "--owner-id", "200", "--guild-id", "300", "--home-channel-id", "400"])
          .pipe(
            Effect.provideService(GatewayEnvironment, { dataDirectory: directory }),
            Effect.provideService(GatewayInput, {
              readSecret: Effect.succeed(Redacted.make("discord-secret")),
            }),
          ),
      );
      expect(await Effect.runPromise(loadDiscordSettings(directory))).toEqual(settings);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  test.each([
    ["", "empty token"],
    ["token with spaces", "whitespace token"],
    ["x".repeat(8193), "oversized token"],
  ])("when the Discord token is %s (%s), rejects setup before writing settings", async (token) => {
    const directory = await mkdtemp(join(tmpdir(), "poppet-discord-input-"));

    try {
      const result = await Effect.runPromise(
        discord
          .setup([
            "setup",
            "--owner-id",
            "200",
            "--guild-id",
            "300",
            "--home-channel-id",
            "400",
            "--bot-token",
            token,
          ])
          .pipe(
            Effect.provideService(GatewayEnvironment, { dataDirectory: directory }),
            Effect.provideService(GatewayInput, noSecretInput),
            Effect.result,
          ),
      );

      expect(result).toHaveProperty("failure.reason", "configuration");
      expect(await readdir(directory)).toEqual([]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  test.each([
    { name: "malformed JSON", file: "channels/discord.json", contents: "discord-secret" },
    {
      name: "empty home channel",
      file: "config.json",
      contents: JSON.stringify({
        discord: { ownerId: "200", guildId: "300", homeChannelId: "" },
      }),
    },
    {
      name: "combined policy and credentials",
      file: "channels/discord.json",
      contents: JSON.stringify({ ...settings, token: "discord-secret" }),
    },
  ])(
    "when Discord settings contain $name, rejects them without exposing their contents",
    async ({ file, contents }) => {
      const directory = await mkdtemp(join(tmpdir(), "poppet-discord-invalid-"));

      try {
        await Effect.runPromise(saveDiscordSettings(directory, settings));
        const path = join(directory, file);
        await writeFile(path, contents);
        const result = await Effect.runPromise(loadDiscordSettings(directory).pipe(Effect.result));
        expect(result).toHaveProperty("failure.reason", "configuration");
        expect(JSON.stringify(result)).not.toContain("discord-secret");
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    },
  );
});
