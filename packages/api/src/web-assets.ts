import { readdir } from "node:fs/promises";
import { join } from "node:path";

type Encoding = "br" | "gzip";

export interface WebAsset {
  readonly type: string;
  readonly body: Uint8Array<ArrayBuffer>;
  readonly encoded: ReadonlyMap<Encoding, Uint8Array<ArrayBuffer>>;
  readonly immutable: boolean;
}

const encodings = [
  ["br", "br"],
  ["gzip", "gz"],
] as const;

/** Loads the built assets with the compressed copies the web build writes beside them. */
export const loadWebAssets = async (directory: string) => {
  const names = new Set(await readdir(directory));
  const files = new Map<string, WebAsset>();

  await Promise.all(
    [...names].map(async (name) => {
      if (/^[a-zA-Z0-9_.-]+$/.test(name) && !/\.(?:br|gz)$/.test(name)) {
        const file = Bun.file(join(directory, name));
        const encoded = new Map<Encoding, Uint8Array<ArrayBuffer>>();

        for (const [encoding, extension] of encodings) {
          if (names.has(`${name}.${extension}`)) {
            encoded.set(encoding, await Bun.file(join(directory, `${name}.${extension}`)).bytes());
          }
        }

        files.set(`/${name}`, {
          type: file.type,
          body: await file.bytes(),
          encoded,
          // Bun names bundled scripts and styles with a content hash, so a new build gets new URLs.
          immutable: /-[a-z0-9]{8}\.(?:js|css)$/.test(name),
        });
      }
    }),
  );

  return files;
};

const accepted = (header: string | null) =>
  new Set(
    (header ?? "").split(",").flatMap((part) => {
      const [name = "", ...parameters] = part.split(";").map((value) => value.trim());
      const quality = parameters.find((value) => value.startsWith("q="));

      return quality !== undefined && Number(quality.slice(2)) <= 0 ? [] : [name.toLowerCase()];
    }),
  );

export const assetResponse = (asset: WebAsset, acceptEncoding: string | null) => {
  const allowed = accepted(acceptEncoding);

  const encoding = encodings
    .map(([name]) => name)
    .find((name) => asset.encoded.has(name) && allowed.has(name));

  const headers = new Headers({
    "content-type": asset.type,
    "cache-control": asset.immutable ? "public, max-age=31536000, immutable" : "no-store",
  });

  if (asset.encoded.size > 0) {
    headers.set("vary", "accept-encoding");
  }

  if (encoding === undefined) {
    return new Response(asset.body, { headers });
  }

  headers.set("content-encoding", encoding);

  return new Response(asset.encoded.get(encoding), { headers });
};
