import { createHash } from "node:crypto";

import { readBounded, timeoutSeconds } from "@poppet/io";
import { Effect, Schema } from "effect";

import { UpdateError } from "#src/commands/update/errors";

export const defaultRepository = "poppet-bot/poppet";

export const ReleaseTarget = Schema.Literals([
  "darwin-arm64",
  "linux-x64-glibc",
  "linux-arm64-glibc",
  "linux-arm64-musl",
]);

export type ReleaseTarget = typeof ReleaseTarget.Type;

export interface ParsedVersion {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly prerelease: ReadonlyArray<string | number>;
}

const semverPattern = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/u;

export const normalizeVersion = (value: string) => value.trim().replace(/^v/u, "");

export const formatTag = (value: string) => `v${normalizeVersion(value)}`;

export const parseVersion = (value: string): ParsedVersion | null => {
  const match = semverPattern.exec(value.trim());

  if (match === null) {
    return null;
  }

  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  const rawPrerelease = match[4];

  if (rawPrerelease === undefined) {
    return { major, minor, patch, prerelease: [] };
  }

  const parts = rawPrerelease.split(".");

  if (parts.some((part) => part.length === 0)) {
    return null;
  }

  return {
    major,
    minor,
    patch,
    prerelease: parts.map((part) => (/^\d+$/u.test(part) ? Number(part) : part)),
  };
};

export const isPrereleaseVersion = (value: string) => {
  const parsed = parseVersion(value);

  return parsed !== null && parsed.prerelease.length > 0;
};

export const compareVersions = (left: string, right: string): number | null => {
  const a = parseVersion(left);
  const b = parseVersion(right);

  if (a === null || b === null) {
    return null;
  }

  if (a.major !== b.major) {
    return a.major > b.major ? 1 : -1;
  }

  if (a.minor !== b.minor) {
    return a.minor > b.minor ? 1 : -1;
  }

  if (a.patch !== b.patch) {
    return a.patch > b.patch ? 1 : -1;
  }

  if (a.prerelease.length === 0 && b.prerelease.length === 0) {
    return 0;
  }

  if (a.prerelease.length === 0) {
    return 1;
  }

  if (b.prerelease.length === 0) {
    return -1;
  }

  const length = Math.max(a.prerelease.length, b.prerelease.length);

  for (let index = 0; index < length; index++) {
    const partA = a.prerelease[index];
    const partB = b.prerelease[index];

    if (partA === undefined) {
      return -1;
    }

    if (partB === undefined) {
      return 1;
    }

    if (partA === partB) {
      continue;
    }

    const aIsNumber = Number.isInteger(partA);
    const bIsNumber = Number.isInteger(partB);

    if (aIsNumber && bIsNumber) {
      return Number(partA) > Number(partB) ? 1 : -1;
    }

    if (aIsNumber) {
      return -1;
    }

    if (bIsNumber) {
      return 1;
    }

    return String(partA) > String(partB) ? 1 : -1;
  }

  return 0;
};

export const detectLinuxLibc = (): "glibc" | "musl" => {
  if (process.env.OPENTUI_LIBC === "musl") {
    return "musl";
  }

  if (process.env.OPENTUI_LIBC === "glibc") {
    return "glibc";
  }

  const report = process.report.getReport();

  const glibc =
    "header" in report &&
    report.header instanceof Object &&
    Object.hasOwn(report.header, "glibcVersionRuntime");

  return glibc ? "glibc" : "musl";
};

export const detectTarget = (
  platform: string = process.platform,
  arch: string = process.arch,
  linuxLibc: () => "glibc" | "musl" = detectLinuxLibc,
): Effect.Effect<ReleaseTarget, UpdateError> => {
  if (platform === "darwin" && arch === "arm64") {
    return Effect.succeed("darwin-arm64");
  }

  if (platform === "linux") {
    const libc = linuxLibc();

    if (arch === "x64" && libc === "glibc") {
      return Effect.succeed("linux-x64-glibc");
    }

    if (arch === "arm64") {
      return Effect.succeed(libc === "musl" ? "linux-arm64-musl" : "linux-arm64-glibc");
    }

    return Effect.fail(
      new UpdateError({
        message: `Prebuilt Poppet releases are not published for linux-${arch}-${libc}.`,
      }),
    );
  }

  return Effect.fail(
    new UpdateError({
      message: `Prebuilt Poppet releases are not published for ${platform}-${arch}.`,
    }),
  );
};

const GitHubAsset = Schema.Struct({
  name: Schema.String,
  browser_download_url: Schema.String,
});

const GitHubRelease = Schema.Struct({
  tag_name: Schema.String,
  draft: Schema.Boolean,
  prerelease: Schema.Boolean,
  assets: Schema.Array(GitHubAsset),
});

export type ReleaseAsset = typeof GitHubAsset.Type;

export type ReleaseRecord = typeof GitHubRelease.Type;

const GitHubReleaseList = Schema.Array(GitHubRelease);
const GitHubReleaseJson = Schema.fromJsonString(GitHubRelease);
const GitHubReleaseListJson = Schema.fromJsonString(GitHubReleaseList);

const metadataMaxBytes = 2 * 1024 * 1024;
const archiveMaxBytes = 250 * 1024 * 1024;

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

const githubHeaders = (accept: string) => ({
  Accept: accept,
  "User-Agent": "poppet-updater",
  "X-GitHub-Api-Version": "2022-11-28",
});

const readResponseBytes = (
  response: Response,
  maxBytes: number,
  timeoutMs: number,
  label: string,
): Effect.Effect<Uint8Array, UpdateError> =>
  Effect.tryPromise({
    try: async (signal) => {
      if (response.body === null) {
        return new Uint8Array();
      }

      return await readBounded(
        response.body,
        maxBytes,
        () => new UpdateError({ message: `${label} exceeded the maximum allowed size.` }),
        AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
      );
    },
    catch: (cause) =>
      cause instanceof UpdateError
        ? cause
        : new UpdateError({ message: `Could not read ${label}: ${String(cause)}` }),
  });

export const fetchReleases = (
  repository: string,
  fetchImpl: FetchLike = fetch,
): Effect.Effect<ReadonlyArray<ReleaseRecord>, UpdateError> =>
  Effect.gen(function* () {
    const url = `https://api.github.com/repos/${repository}/releases?per_page=30`;
    const timeoutMs = (yield* timeoutSeconds("updateRequestSeconds")) * 1000;

    const response = yield* Effect.tryPromise({
      try: () =>
        fetchImpl(url, {
          headers: githubHeaders("application/vnd.github+json"),
          redirect: "follow",
          signal: AbortSignal.timeout(timeoutMs),
        }),
      catch: (cause) =>
        new UpdateError({ message: `Could not check GitHub releases: ${String(cause)}` }),
    });

    if (!response.ok) {
      return yield* new UpdateError({
        message: `GitHub releases request failed with HTTP ${response.status}.`,
      });
    }

    const bytes = yield* readResponseBytes(
      response,
      metadataMaxBytes,
      timeoutMs,
      "GitHub releases response",
    );

    return yield* Schema.decodeUnknownEffect(GitHubReleaseListJson)(
      new TextDecoder().decode(bytes),
    ).pipe(
      Effect.mapError(
        () => new UpdateError({ message: "GitHub releases response had an unexpected shape." }),
      ),
    );
  });

export const fetchReleaseByTag = (
  repository: string,
  tag: string,
  fetchImpl: FetchLike = fetch,
): Effect.Effect<ReleaseRecord, UpdateError> =>
  Effect.gen(function* () {
    const normalizedTag = formatTag(tag);
    const url = `https://api.github.com/repos/${repository}/releases/tags/${encodeURIComponent(normalizedTag)}`;
    const timeoutMs = (yield* timeoutSeconds("updateRequestSeconds")) * 1000;

    const response = yield* Effect.tryPromise({
      try: () =>
        fetchImpl(url, {
          headers: githubHeaders("application/vnd.github+json"),
          redirect: "follow",
          signal: AbortSignal.timeout(timeoutMs),
        }),
      catch: (cause) =>
        new UpdateError({
          message: `Could not fetch release ${normalizedTag}: ${String(cause)}`,
        }),
    });

    if (response.status === 404) {
      return yield* new UpdateError({
        message: `Release ${normalizedTag} was not found on GitHub.`,
      });
    }

    if (!response.ok) {
      return yield* new UpdateError({
        message: `GitHub release lookup for ${normalizedTag} failed with HTTP ${response.status}.`,
      });
    }

    const bytes = yield* readResponseBytes(
      response,
      metadataMaxBytes,
      timeoutMs,
      `release ${normalizedTag}`,
    );

    return yield* Schema.decodeUnknownEffect(GitHubReleaseJson)(
      new TextDecoder().decode(bytes),
    ).pipe(
      Effect.mapError(
        () => new UpdateError({ message: "GitHub release response had an unexpected shape." }),
      ),
    );
  });

export const selectLatestRelease = (
  releases: ReadonlyArray<ReleaseRecord>,
  includePrereleases: boolean,
): ReleaseRecord | null => {
  const eligible = releases.filter((release) => {
    if (release.draft) {
      return false;
    }

    if (parseVersion(release.tag_name) === null) {
      return false;
    }

    const prerelease = release.prerelease || isPrereleaseVersion(release.tag_name);

    return includePrereleases || !prerelease;
  });

  if (eligible.length === 0) {
    return null;
  }

  return eligible.reduce((best, candidate) => {
    const order = compareVersions(candidate.tag_name, best.tag_name);

    return order !== null && order > 0 ? candidate : best;
  });
};

export const archiveAssetName = (tag: string, target: ReleaseTarget) =>
  `poppet-${formatTag(tag)}-${target}.tar.gz`;

export const findReleaseAssets = (
  release: ReleaseRecord,
  target: ReleaseTarget,
): Effect.Effect<
  { readonly archive: ReleaseAsset; readonly checksums: ReleaseAsset },
  UpdateError
> => {
  const archiveName = archiveAssetName(release.tag_name, target);
  const archive = release.assets.find((asset) => asset.name === archiveName);
  const checksums = release.assets.find((asset) => asset.name === "SHA256SUMS");

  if (archive === undefined) {
    return Effect.fail(
      new UpdateError({
        message: `Release ${release.tag_name} does not contain ${archiveName}.`,
      }),
    );
  }

  if (checksums === undefined) {
    return Effect.fail(
      new UpdateError({
        message: `Release ${release.tag_name} is missing SHA256SUMS.`,
      }),
    );
  }

  return Effect.succeed({ archive, checksums });
};

export const downloadAsset = (
  asset: ReleaseAsset,
  maxBytes: number,
  fetchImpl: FetchLike = fetch,
): Effect.Effect<Uint8Array, UpdateError> =>
  Effect.gen(function* () {
    let url: URL;

    try {
      url = new URL(asset.browser_download_url);
    } catch {
      return yield* new UpdateError({
        message: `Release asset ${asset.name} has an invalid download URL.`,
      });
    }

    if (url.protocol !== "https:") {
      return yield* new UpdateError({
        message: `Refusing to download ${asset.name} over insecure protocol ${url.protocol}.`,
      });
    }

    const timeoutMs = (yield* timeoutSeconds("updateDownloadSeconds")) * 1000;

    const response = yield* Effect.tryPromise({
      try: () =>
        fetchImpl(url.toString(), {
          headers: githubHeaders("application/octet-stream"),
          redirect: "follow",
          signal: AbortSignal.timeout(timeoutMs),
        }),
      catch: (cause) =>
        new UpdateError({ message: `Could not download ${asset.name}: ${String(cause)}` }),
    });

    if (!response.ok) {
      return yield* new UpdateError({
        message: `Download of ${asset.name} failed with HTTP ${response.status}.`,
      });
    }

    return yield* readResponseBytes(response, maxBytes, timeoutMs, asset.name);
  });

export const downloadArchiveAndVerify = (
  release: ReleaseRecord,
  target: ReleaseTarget,
  fetchImpl: FetchLike = fetch,
): Effect.Effect<{ readonly bytes: Uint8Array; readonly sha256: string }, UpdateError> =>
  Effect.gen(function* () {
    const { archive, checksums } = yield* findReleaseAssets(release, target);
    const sumsBytes = yield* downloadAsset(checksums, metadataMaxBytes, fetchImpl);
    const expected = parseSha256Sums(new TextDecoder().decode(sumsBytes)).get(archive.name);

    if (expected === undefined) {
      return yield* new UpdateError({
        message: `SHA256SUMS for ${release.tag_name} does not list ${archive.name}.`,
      });
    }

    const archiveBytes = yield* downloadAsset(archive, archiveMaxBytes, fetchImpl);
    const actual = sha256Hex(archiveBytes);

    if (actual !== expected) {
      return yield* new UpdateError({
        message: `Checksum mismatch for ${archive.name}: expected ${expected}, got ${actual}.`,
      });
    }

    return { bytes: archiveBytes, sha256: actual };
  });

export const sha256Hex = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex").toLowerCase();

export const parseSha256Sums = (text: string): ReadonlyMap<string, string> => {
  const map = new Map<string, string>();

  for (const rawLine of text.split(/\r?\n/u)) {
    const line = rawLine.trim();

    if (line.length === 0) {
      continue;
    }

    const match = /^([0-9a-fA-F]{64})\s+\*?(.+)$/u.exec(line);

    if (match === null) {
      continue;
    }

    const digest = match[1]?.toLowerCase();
    const filename = match[2]?.trim().replace(/^\.\//u, "");

    if (digest !== undefined && filename !== undefined && filename.length > 0) {
      map.set(filename, digest);
    }
  }

  return map;
};

export const extractPoppetBinary = (
  archiveBytes: Uint8Array,
): Effect.Effect<Uint8Array, UpdateError> =>
  Effect.tryPromise({
    try: async () => {
      const archive = new Bun.Archive(archiveBytes);
      const files = await archive.files();
      const entry = files.get("poppet") ?? files.get("./poppet");

      if (entry === undefined) {
        throw new UpdateError({
          message: "The release archive does not contain a poppet executable.",
        });
      }

      const binary = await entry.bytes();

      if (binary.length === 0) {
        throw new UpdateError({
          message: "The release archive contained an empty poppet executable.",
        });
      }

      return binary;
    },
    catch: (cause) =>
      cause instanceof UpdateError
        ? cause
        : new UpdateError({ message: `Could not extract release archive: ${String(cause)}` }),
  });
