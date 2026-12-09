import { describe, expect, test } from "bun:test";
import { chmod, link, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect, Layer, Redacted, Schema } from "effect";

import { GatewayAdapter } from "#src/adapter";
import { GatewayEnvironment } from "#src/registration";
import {
  configuredGatewaySettings,
  gatewaySettings,
  loadGatewaySettings,
  saveGatewaySettings,
} from "#src/settings";
import { parseSetupFlags } from "#src/setup";

import { makeFIFO } from "../../../tools/testing/fifo";

const parseTestFlags = (args: ReadonlyArray<string>) =>
  Effect.runPromise(
    parseSetupFlags(args, "test", "setup --a <id> --b <id>", ["a", "b"], ["opt"]).pipe(
      Effect.result,
    ),
  );

describe.concurrent("settings.ts", () => {
  test("when gateway settings are saved or read, protects files and rejects overly permissive modes", async () => {
    const directory = await mkdtemp(join(tmpdir(), "poppet-gateway-settings-"));
    const path = join(directory, "channels/test-gateway.json");

    try {
      expect(await Effect.runPromise(loadGatewaySettings(directory, "test-gateway"))).toBeNull();
      await Effect.runPromise(saveGatewaySettings(directory, "test-gateway", "gateway-secret"));
      expect((await stat(join(directory, "channels"))).mode & 0o777).toBe(0o700);
      expect((await stat(path)).mode & 0o777).toBe(0o600);
      expect(await Effect.runPromise(loadGatewaySettings(directory, "test-gateway"))).toBe(
        "gateway-secret",
      );
      await chmod(path, 0o644);

      const widened = await Effect.runPromise(
        loadGatewaySettings(directory, "test-gateway").pipe(Effect.result),
      );

      expect(widened).toHaveProperty("failure.reason", "configuration");
      expect((await stat(path)).mode & 0o777).toBe(0o644);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  test.each(["symlink", "hardlink", "oversized", "fifo"])(
    "when gateway settings are %s, rejects them without exposing content or changing link targets",
    async (kind) => {
      const directory = await mkdtemp(join(tmpdir(), "poppet-gateway-invalid-"));

      try {
        await Effect.runPromise(saveGatewaySettings(directory, "test-gateway", "gateway-secret"));
        const path = join(directory, "channels/test-gateway.json");
        const other = join(directory, "other");
        await writeFile(other, "gateway-secret", { mode: 0o644 });
        await rm(path);

        if (kind === "symlink") {
          await symlink(other, path);
        } else if (kind === "hardlink") {
          await link(other, path);
        } else if (kind === "fifo") {
          makeFIFO(path);
        } else {
          await writeFile(path, "gateway-secret".repeat(2000));
        }

        const result = await Effect.runPromise(
          loadGatewaySettings(directory, "test-gateway").pipe(Effect.result),
        );

        expect(result).toHaveProperty("failure.reason", "configuration");
        expect(JSON.stringify(result)).not.toContain("gateway-secret");
        expect(await readFile(other, "utf8")).toBe("gateway-secret");
        expect((await stat(other)).mode & 0o777).toBe(0o644);
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    },
  );

  test("when setup flags are parsed, accepts equals syntax and any order and rejects malformed invocations", async () => {
    expect(await parseTestFlags(["setup", "--opt=3", "--b=2", "--a=1"])).toEqual(
      expect.objectContaining({ success: { a: "1", b: "2", opt: "3" } }),
    );

    for (const bad of [
      ["other", "--a", "1", "--b", "2"],
      ["setup", "--a", "1"],
      ["setup", "--a", "1", "--b"],
      ["setup", "--a", "1", "--b", "2", "--a", "3"],
      ["setup", "--a", "1", "--b", "2", "--opt", "3", "--opt", "4"],
      ["setup", "--a", "1", "--b", "2", "--unknown", "secret"],
      ["setup", "--a", "1", "--b", "2", "positional-secret"],
    ]) {
      const result = await parseTestFlags(bad);
      expect(result).toHaveProperty("failure.reason", "configuration");
      expect(JSON.stringify(result)).not.toContain("secret");
    }
  });

  test("when configuredGatewaySettings saves and loads, separates policy from credentials and preserves other config", async () => {
    const directory = await mkdtemp(join(tmpdir(), "poppet-gateway-configured-"));

    const store = configuredGatewaySettings(
      "discord",
      "Discord",
      Schema.Struct({
        ownerId: Schema.String.check(Schema.isMinLength(1)),
        guildId: Schema.String.check(Schema.isMinLength(1)),
        homeChannelId: Schema.String.check(Schema.isMinLength(1)),
      }),
      Schema.Struct({ token: Schema.RedactedFromValue(Schema.String) }),
    );

    const saved = {
      ownerId: "200",
      guildId: "300",
      homeChannelId: "400",
      token: Redacted.make("gateway-secret"),
    };

    try {
      await writeFile(join(directory, "config.json"), JSON.stringify({ model: "saved-model" }));
      await Effect.runPromise(store.save(directory, saved));
      const config = await readFile(join(directory, "config.json"), "utf8");
      const credentials = await readFile(join(directory, "channels/discord.json"), "utf8");
      expect(JSON.parse(config)).toEqual({
        model: "saved-model",
        discord: { ownerId: "200", guildId: "300", homeChannelId: "400" },
      });
      expect(config).not.toContain("gateway-secret");
      expect(JSON.parse(credentials)).toEqual({ token: "gateway-secret" });
      expect(await Effect.runPromise(store.load(directory))).toEqual(saved);

      await writeFile(join(directory, "config.json"), '{"unknown":true}');
      await expect(
        Effect.runPromise(store.save(directory, { ...saved, token: Redacted.make("next-secret") })),
      ).rejects.toHaveProperty("reason", "configuration");
      expect(await readFile(join(directory, "channels/discord.json"), "utf8")).toBe(credentials);

      await writeFile(join(directory, "config.json"), JSON.stringify({ model: "saved-model" }));
      expect(await Effect.runPromise(store.load(directory))).toBeNull();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
  test("when a gateway token is mapped to a secret, it replaces the saved token and stands in for a missing file", async () => {
    const directory = await mkdtemp(join(tmpdir(), "poppet-gateway-tokens-"));
    const Credentials = Schema.Struct({ token: Schema.RedactedFromValue(Schema.String) });
    const policy = { ownerId: "1", guildId: "2", homeChannelId: "3" };

    const configured = configuredGatewaySettings(
      "discord",
      "Discord",
      Schema.Struct({
        ownerId: Schema.String,
        guildId: Schema.String,
        homeChannelId: Schema.String,
      }),
      Credentials,
      { token: "discord" },
    );

    const required = gatewaySettings("telegram", "Telegram", Credentials, { token: "telegram" });

    const loadToken = (
      loader: typeof configured.loader | typeof required.loader,
      secret: string | null,
    ) => {
      let token: string | null = null;

      return Effect.runPromise(
        loader(async (settings) => {
          token = Redacted.value(settings.token);

          return Layer.effect(GatewayAdapter, Effect.die("Not started"));
        }).pipe(
          Effect.flatMap((layer) =>
            layer === null ? Effect.void : Effect.exit(Effect.scoped(Layer.build(layer))),
          ),
          Effect.map(() => token),
          Effect.provideService(GatewayEnvironment, {
            dataDirectory: directory,
            readSecret: () => Effect.succeed(secret === null ? null : Redacted.make(secret)),
          }),
        ),
      );
    };

    try {
      await writeFile(join(directory, "config.json"), JSON.stringify({ discord: policy }));
      expect(await loadToken(configured.loader, "from-secret")).toBe("from-secret");
      expect(await loadToken(configured.loader, null)).toBeNull();
      expect(await loadToken(required.loader, "from-secret")).toBeNull();

      await Effect.runPromise(
        configured.save(directory, { ...policy, token: Redacted.make("saved") }),
      );
      expect(await loadToken(configured.loader, "from-secret")).toBe("from-secret");
      expect(await loadToken(configured.loader, null)).toBe("saved");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
