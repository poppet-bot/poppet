import { describe, expect, test } from "bun:test";

import { Effect } from "effect";

import { signIn } from "#src/oauth/sign-in";
import { oauthHarness } from "#src/test/oauth-harness";

describe("signIn", () => {
  test("when a challenge advertises another origin, refuses it unless metadata is explicitly configured", async () => {
    const state = await oauthHarness({
      customDiscovery: true,
      advertisedMetadata: "http://localhost:1/meta",
    });

    try {
      await expect(state.login()).rejects.toMatchObject({
        message: expect.stringContaining("MCP server origin"),
      });
      expect(state.opened).toHaveLength(0);
      const metadata = new URL("/custom-resource", state.config.url).href;
      await state.login({ ...state.config, oauth: { resourceMetadataUrl: metadata } });
      expect(state.opened).toHaveLength(1);
      expect(state.server.events.some((event) => event.path === "/custom-resource")).toBe(true);
    } finally {
      await state.close();
    }
  });

  test("when a callback repeats the expected issuer, rejects it before token exchange", async () => {
    const state = await oauthHarness({}, true);

    try {
      await expect(state.login()).rejects.toThrow("invalid code or registration");
      expect(state.server.events.some((event) => event.path === "/token")).toBe(false);
    } finally {
      await state.close();
    }
  });

  test("when the token endpoint is a private address, names the blocked endpoint", async () => {
    const state = await oauthHarness({ tokenEndpoint: "https://10.0.0.1/token" });

    try {
      const failure = await state.run(Effect.flip(state.signIn()));

      expect(failure.message).toContain("OAuth endpoints must use public HTTPS");
    } finally {
      await state.close();
    }
  });

  test("when the token endpoint rejects the authorization code, names the OAuth error code", async () => {
    const state = await oauthHarness();

    try {
      const failure = await state.run(
        Effect.flip(
          signIn(state.config, {
            noBrowser: false,
            remote: false,
            paste: Effect.never,
            open: (url) =>
              Effect.promise(async () => {
                const callback = await state.server.approve(new URL(url));
                callback.searchParams.set("code", "forged");
                await fetch(callback);
              }),
            timeoutMs: 5000,
            now: Date.now,
          }),
        ),
      );

      expect(failure.message).toContain("sign-in failed (invalid_grant)");
    } finally {
      await state.close();
    }
  });
});
