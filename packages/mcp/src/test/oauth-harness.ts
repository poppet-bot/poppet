import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ApiKeyStore } from "@poppet/credentials";
import { ProviderEnvironment } from "@poppet/provider";
import type { SecretStore } from "@poppet/secrets";
import { fixedSecrets } from "@poppet/secrets/test";
import { Console, Effect, Layer } from "effect";

import { MCPSignInsLive } from "#src/oauth/record";
import type { MCPOAuthServer, MCPSignIns } from "#src/oauth/record";
import { signIn } from "#src/oauth/sign-in";
import { serveOAuth } from "#src/test/oauth-server";
import type { OAuthFixtureOptions } from "#src/test/oauth-server";

export const quiet = Effect.provideService(Console.Console, {
  ...console,
  log: () => {},
  error: () => {},
  warn: () => {},
});

/** An MCP server with OAuth, and a protected sign-in store for it. */
export const oauthHarness = async (options: OAuthFixtureOptions = {}, duplicateIssuer = false) => {
  const directory = await mkdtemp(join(tmpdir(), "poppet-mcp-oauth-"));
  const server = serveOAuth(options);
  const opened: Array<string> = [];

  const config: MCPOAuthServer = {
    id: "remote",
    enabled: true,
    url: server.url,
    oauth: {},
    tools: ["read"],
  };

  const signIns = MCPSignInsLive.pipe(
    Layer.provide(
      Layer.succeed(ProviderEnvironment, { applicationName: "Test", dataDirectory: directory }),
    ),
  );

  const services = Layer.mergeAll(
    signIns,
    fixedSecrets({ OAUTH_CLIENT_SECRET: "vault-oauth-secret" }),
    Layer.succeed(ApiKeyStore, {
      read: () => Effect.die("Unexpected credential read"),
      write: () => Effect.die("Unexpected credential write"),
      remove: () => Effect.die("Unexpected credential deletion"),
      readSecret: () => Effect.succeed(null),
    }),
  );

  const login = (configured = config) =>
    signIn(configured, {
      noBrowser: false,
      remote: false,
      paste: Effect.never,
      open: (url) =>
        Effect.promise(async () => {
          opened.push(url);
          const callback = await server.approve(new URL(url));

          if (duplicateIssuer) {
            const issuer = `${new URL(configured.url).origin}/`;
            callback.searchParams.append("iss", issuer);
            callback.searchParams.append("iss", issuer);
          }

          await fetch(callback);
        }),
      timeoutMs: 5000,
      now: Date.now,
    });

  return {
    server,
    config,
    opened,
    services,
    run: <A, E>(program: Effect.Effect<A, E, MCPSignIns | ApiKeyStore | SecretStore>) =>
      Effect.runPromise(program.pipe(Effect.provide(services), quiet)),
    signIn: login,
    login: (configured = config) =>
      Effect.runPromise(login(configured).pipe(Effect.provide(services), quiet)),
    close: async () => {
      await server.stop();
      await rm(directory, { recursive: true, force: true });
    },
  };
};
