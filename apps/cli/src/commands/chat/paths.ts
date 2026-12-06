import { readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

import { Effect } from "effect";

export interface PathEntry {
  readonly name: string;
  readonly kind: "directory" | "file";
}

export const expandHomePath = (path: string, home = homedir()): string => {
  if (path === "~") {
    return home;
  }

  if (path.startsWith("~/")) {
    return join(home, path.slice(2));
  }

  return path;
};

const compareEntries = (left: PathEntry, right: PathEntry) => {
  if (left.kind !== right.kind) {
    return left.kind === "directory" ? -1 : 1;
  }

  return left.name.localeCompare(right.name, undefined, { sensitivity: "base" });
};

export const listPathEntries = (
  directory: string,
  home = homedir(),
): Effect.Effect<ReadonlyArray<PathEntry>> =>
  Effect.tryPromise({
    try: async () => {
      const target = resolve(expandHomePath(directory === "" ? "." : directory, home));
      const dirents = await readdir(target, { withFileTypes: true });

      const resolved = await Promise.all(
        dirents.map(async (dirent): Promise<PathEntry | null> => {
          if (dirent.isDirectory()) {
            return { name: dirent.name, kind: "directory" };
          }

          if (dirent.isFile()) {
            return { name: dirent.name, kind: "file" };
          }

          if (dirent.isSymbolicLink()) {
            try {
              const info = await stat(join(target, dirent.name));

              if (info.isDirectory()) {
                return { name: dirent.name, kind: "directory" };
              }

              if (info.isFile()) {
                return { name: dirent.name, kind: "file" };
              }
            } catch {
              return null;
            }
          }

          return null;
        }),
      );

      return resolved
        .filter((entry): entry is PathEntry => entry !== null)
        .toSorted(compareEntries);
    },
    catch: () => undefined,
  }).pipe(Effect.catch(() => Effect.succeed([])));
