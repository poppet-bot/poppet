import { describe, expect, test } from "bun:test";

import { Effect } from "effect";

import {
  archiveAssetName,
  compareVersions,
  detectTarget,
  downloadArchiveAndVerify,
  extractPoppetBinary,
  parseSha256Sums,
  selectLatestRelease,
  sha256Hex,
} from "#src/commands/update/release";
import type { FetchLike, ReleaseRecord } from "#src/commands/update/release";

const makeRelease = (
  tag: string,
  options: { draft?: boolean; prerelease?: boolean } = {},
): ReleaseRecord => ({
  tag_name: tag,
  draft: options.draft ?? false,
  prerelease: options.prerelease ?? false,
  assets: [],
});

describe("update release helpers", () => {
  test("when comparing SemVer strings, orders prereleases before stable versions", () => {
    expect(compareVersions("v0.0.0-alpha.1", "v0.0.0-alpha.2")).toBe(-1);
    expect(compareVersions("v0.0.0-alpha.2", "v0.0.0-alpha.10")).toBe(-1);
    expect(compareVersions("v0.1.0-rc.1", "v0.1.0")).toBe(-1);
    expect(compareVersions("v0.2.0", "v0.1.9")).toBe(1);
    expect(compareVersions("0.1.0", "v0.1.0")).toBe(0);
    expect(compareVersions("not-a-version", "v0.1.0")).toBeNull();
  });

  test("when selecting the latest release, skips drafts and filters prereleases unless requested", () => {
    const releases = [
      makeRelease("v0.1.0"),
      makeRelease("v0.3.0", { draft: true }),
      makeRelease("v0.2.0-rc.1", { prerelease: true }),
      makeRelease("v0.1.5"),
    ];

    expect(selectLatestRelease(releases, false)?.tag_name).toBe("v0.1.5");
    expect(selectLatestRelease(releases, true)?.tag_name).toBe("v0.2.0-rc.1");
  });

  test("when detecting the host target, maps supported platforms and rejects unsupported ones", async () => {
    expect(await Effect.runPromise(detectTarget("darwin", "arm64"))).toBe("darwin-arm64");
    expect(await Effect.runPromise(detectTarget("linux", "x64", () => "glibc"))).toBe(
      "linux-x64-glibc",
    );
    expect(await Effect.runPromise(detectTarget("linux", "arm64", () => "musl"))).toBe(
      "linux-arm64-musl",
    );

    await expect(Effect.runPromise(detectTarget("win32", "x64"))).rejects.toThrow(
      /not published for win32-x64/u,
    );
  });

  test("when parsing SHA256SUMS, normalizes standard and dot-slash filenames", () => {
    const digestA = "a".repeat(64);
    const digestB = "b".repeat(64);

    const parsed = parseSha256Sums(
      `${digestA}  poppet-v0.1.0-darwin-arm64.tar.gz\n${digestB} *./poppet-v0.1.0-linux-x64-glibc.tar.gz\n`,
    );

    expect(parsed.get("poppet-v0.1.0-darwin-arm64.tar.gz")).toBe(digestA);
    expect(parsed.get("poppet-v0.1.0-linux-x64-glibc.tar.gz")).toBe(digestB);
  });

  test("when downloading a release archive, verifies its SHA-256 checksum before extraction", async () => {
    const payload = new TextEncoder().encode("#!/bin/sh\necho poppet v0.2.0\n");

    const archiveBytes = await new Bun.Archive(
      { poppet: payload, LICENSE: "BSD" },
      { compress: "gzip" },
    ).bytes();

    const assetName = archiveAssetName("v0.2.0", "darwin-arm64");
    const checksum = sha256Hex(archiveBytes);

    const release: ReleaseRecord = {
      tag_name: "v0.2.0",
      draft: false,
      prerelease: false,
      assets: [
        { name: assetName, browser_download_url: `https://example.test/${assetName}` },
        { name: "SHA256SUMS", browser_download_url: "https://example.test/SHA256SUMS" },
      ],
    };

    const fakeFetch: FetchLike = async (url) =>
      url.endsWith("SHA256SUMS")
        ? new Response(`${checksum}  ${assetName}\n`, { status: 200 })
        : new Response(archiveBytes, { status: 200 });

    const downloaded = await Effect.runPromise(
      downloadArchiveAndVerify(release, "darwin-arm64", fakeFetch),
    );

    const extracted = await Effect.runPromise(extractPoppetBinary(downloaded.bytes));

    expect(new TextDecoder().decode(extracted)).toBe("#!/bin/sh\necho poppet v0.2.0\n");

    const badChecksumFetch: FetchLike = async (url) =>
      url.endsWith("SHA256SUMS")
        ? new Response(`${"0".repeat(64)}  ${assetName}\n`, { status: 200 })
        : new Response(archiveBytes, { status: 200 });

    await expect(
      Effect.runPromise(downloadArchiveAndVerify(release, "darwin-arm64", badChecksumFetch)),
    ).rejects.toThrow(/Checksum mismatch/u);
  });
});
