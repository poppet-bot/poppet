import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";

import { loadWebAssets, webHandler } from "@poppet/api";
import type { ApiTokens, WebChat, WebSettings } from "@poppet/api";

import { webAssetDirectory } from "#src/commands/worker/host";

const settings: WebSettings = {
  origin: "https://chat.example.test",
  hostname: "127.0.0.1",
  port: 8080,
  accessKeyHash: createHash("sha256").update("unused").digest("hex"),
};

const unused = new Proxy(
  {},
  {
    get: () => {
      throw new Error("Unexpected API operation");
    },
  },
);

// SAFETY: Page assets are served before any chat or token operation runs, so no member is read.
const chat = unused as WebChat["Service"];

// SAFETY: As above.
const tokens = unused as ApiTokens["Service"];

describe("webAssetDirectory", () => {
  test("when a conversation deep link opens, loads the production scripts and styles", async () => {
    const assets = await loadWebAssets(webAssetDirectory);
    const handler = webHandler(settings, chat, tokens, assets);

    const send = (path: string) =>
      handler(
        new Request(`${settings.origin}${path}`, {
          headers: { host: new URL(settings.origin).host },
        }),
      );

    const page = await send("/chat/example");
    const html = await page.text();

    const paths = [...html.matchAll(/(?:src|href)="([^"]+\.(?:js|css))"/g)].map(
      (match) => match[1]!,
    );

    expect(paths.some((path) => path.endsWith(".js"))).toBe(true);
    expect(paths.some((path) => path.endsWith(".css"))).toBe(true);

    const lazyPaths = await Promise.all(
      paths.map(async (path) => {
        const url = new URL(path, `${settings.origin}/chat/example`);
        const response = await send(url.pathname);
        expect(response.status).toBe(200);
        expect(response.headers.get("content-type")).toContain(
          path.endsWith(".js") ? "javascript" : "css",
        );

        // Scripts load the Markdown renderer as a separate chunk with import().
        return [...(await response.text()).matchAll(/import\("(\/[^"]+\.js)"\)/g)].map(
          (match) => match[1]!,
        );
      }),
    );

    expect(lazyPaths.flat()).toHaveLength(1);

    for (const path of lazyPaths.flat()) {
      const response = await send(path);
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toContain("javascript");
    }

    expect([...assets.keys()].toSorted()).toEqual(
      ["/index.html", ...paths, ...lazyPaths.flat()].toSorted(),
    );
    expect([...assets.values()].map((asset) => [...asset.encoded.keys()].toSorted())).toEqual(
      [...assets.keys()].map(() => ["br", "gzip"]),
    );
  });
});
