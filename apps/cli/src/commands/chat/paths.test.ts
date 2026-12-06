import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect } from "effect";

import { expandHomePath, listPathEntries } from "#src/commands/chat/paths";

describe("chat path helpers", () => {
  test("when expanding home paths, rewrites leading ~ and ~/ only", () => {
    expect(expandHomePath("~", "/home/alice")).toBe("/home/alice");
    expect(expandHomePath("~/Desktop/shot.png", "/home/alice")).toBe(
      "/home/alice/Desktop/shot.png",
    );
    expect(expandHomePath("~other/file.txt", "/home/alice")).toBe("~other/file.txt");
    expect(expandHomePath("./notes.md", "/home/alice")).toBe("./notes.md");
  });

  test("when listing a directory, sorts directories before files, follows symlinks, and handles missing paths", async () => {
    const root = await mkdtemp(join(tmpdir(), "poppet-paths-"));

    try {
      await mkdir(join(root, "zeta"));
      await mkdir(join(root, "Alpha"));
      await writeFile(join(root, "notes.md"), "hello");
      await writeFile(join(root, "README.md"), "readme");
      await symlink(join(root, "zeta"), join(root, "link-dir"));
      await symlink(join(root, "notes.md"), join(root, "link-file"));
      await symlink(join(root, "does-not-exist"), join(root, "broken-link"));

      const entries = await Effect.runPromise(listPathEntries(root));

      expect(entries).toEqual([
        { name: "Alpha", kind: "directory" },
        { name: "link-dir", kind: "directory" },
        { name: "zeta", kind: "directory" },
        { name: "link-file", kind: "file" },
        { name: "notes.md", kind: "file" },
        { name: "README.md", kind: "file" },
      ]);

      const homeEntries = await Effect.runPromise(listPathEntries("~/", root));
      expect(homeEntries.map((entry) => entry.name)).toContain("notes.md");

      const missing = await Effect.runPromise(listPathEntries(join(root, "missing")));
      expect(missing).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
