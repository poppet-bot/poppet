import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { WorkerError } from "@poppet/platform";
import type { WorkerAction } from "@poppet/platform";
import { Effect } from "effect";

import { UpdateError } from "#src/commands/update/errors";
import { archiveAssetName, sha256Hex } from "#src/commands/update/release";
import type { FetchLike, ReleaseRecord } from "#src/commands/update/release";
import { checkForUpdate, performRollback, performUpdate } from "#src/commands/update/service";
import type { UpdateEnvironment } from "#src/commands/update/service";
import { testWorker } from "#src/test/worker";

const inactiveWorker = () =>
  testWorker({
    status: () => Effect.succeed(null),
  });

const makeArchive = async (contents: string) =>
  await new Bun.Archive(
    { poppet: new TextEncoder().encode(contents), LICENSE: "BSD" },
    { compress: "gzip" },
  ).bytes();

const createStore = async (dataDirectory: string, migrationId: number, note: string) => {
  const dir = join(dataDirectory, "store");
  await mkdir(dir, { recursive: true });
  const db = new Database(join(dir, "poppet.sqlite"));

  try {
    db.run(
      "CREATE TABLE IF NOT EXISTS effect_sql_migrations (migration_id INTEGER PRIMARY KEY, name TEXT)",
    );
    db.run("CREATE TABLE IF NOT EXISTS notes (body TEXT)");
    db.run("INSERT INTO effect_sql_migrations (migration_id, name) VALUES (?, ?)", [
      migrationId,
      `m_${migrationId}`,
    ]);
    db.run("INSERT INTO notes (body) VALUES (?)", [note]);
  } finally {
    db.close();
  }
};

const readStoreNotes = (dataDirectory: string) => {
  const db = new Database(join(dataDirectory, "store", "poppet.sqlite"), { readonly: true });

  try {
    return db
      .query<{ readonly body: string }, []>("SELECT body FROM notes ORDER BY rowid")
      .all()
      .map((row) => row.body);
  } finally {
    db.close();
  }
};

const createReleaseServer = async (
  entries: ReadonlyArray<{
    readonly tag: string;
    readonly prerelease?: boolean;
    readonly binary: string;
  }>,
): Promise<FetchLike> => {
  const releases: Array<ReleaseRecord> = [];
  const bodies = new Map<string, Uint8Array>();

  for (const entry of entries) {
    const archiveBytes = await makeArchive(entry.binary);
    const assetName = archiveAssetName(entry.tag, "darwin-arm64");
    const checksum = sha256Hex(archiveBytes);
    const archiveUrl = `https://downloads.example.test/${assetName}`;
    const sumsUrl = `https://downloads.example.test/${entry.tag}/SHA256SUMS`;

    bodies.set(archiveUrl, archiveBytes);
    bodies.set(sumsUrl, new TextEncoder().encode(`${checksum}  ${assetName}\n`));

    releases.push({
      tag_name: entry.tag,
      draft: false,
      prerelease: entry.prerelease ?? false,
      assets: [
        { name: assetName, browser_download_url: archiveUrl },
        { name: "SHA256SUMS", browser_download_url: sumsUrl },
      ],
    });
  }

  return async (url) => {
    if (url.includes("/releases?per_page=")) {
      return new Response(JSON.stringify(releases), { status: 200 });
    }

    const tagMatch = /\/releases\/tags\/([^/?]+)$/u.exec(url);

    if (tagMatch !== null) {
      const tag = decodeURIComponent(tagMatch[1] ?? "");
      const found = releases.find((release) => release.tag_name === tag);

      return found
        ? new Response(JSON.stringify(found), { status: 200 })
        : new Response("Not Found", { status: 404 });
    }

    const bytes = bodies.get(url);

    return bytes
      ? new Response(bytes, { status: 200 })
      : new Response("Not Found", { status: 404 });
  };
};

describe("poppet update and rollback", () => {
  test("when checking for updates, follows prereleases with --pre or from a prerelease build", async () => {
    const dir = await mkdtemp(join(tmpdir(), "poppet-update-check-"));

    try {
      const fetchImpl = await createReleaseServer([
        { tag: "v0.1.0", binary: "bin-0.1.0" },
        { tag: "v0.2.0-alpha.1", prerelease: true, binary: "bin-0.2.0-alpha.1" },
      ]);

      const baseEnv: UpdateEnvironment = {
        repository: "poppet-bot/poppet",
        currentVersion: "0.1.0",
        isStandalone: true,
        executablePath: join(dir, "poppet"),
        target: Effect.succeed("darwin-arm64"),
        fetch: fetchImpl,
        smokeTest: () => Effect.void,
        worker: inactiveWorker(),
      };

      const stableCheck = await Effect.runPromise(checkForUpdate(dir, { pre: false }, baseEnv));
      expect(stableCheck.latestVersion).toBe("0.1.0");
      expect(stableCheck.updateAvailable).toBe(false);
      expect(stableCheck.rollbackAvailable).toBe(false);

      const preCheck = await Effect.runPromise(checkForUpdate(dir, { pre: true }, baseEnv));
      expect(preCheck.latestVersion).toBe("0.2.0-alpha.1");
      expect(preCheck.updateAvailable).toBe(true);
      expect(preCheck.prerelease).toBe(true);

      const fromAlphaCheck = await Effect.runPromise(
        checkForUpdate(dir, { pre: false }, { ...baseEnv, currentVersion: "0.0.0-alpha.1" }),
      );

      expect(fromAlphaCheck.latestVersion).toBe("0.2.0-alpha.1");
      expect(fromAlphaCheck.updateAvailable).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test.each([true, false])(
    "when updating and rolling back with restart=%s, respects the restart setting and preserves live data",
    async (restart) => {
      const dir = await mkdtemp(join(tmpdir(), "poppet-update-flow-"));

      try {
        const dataDir = join(dir, "data");
        const binPath = join(dir, "poppet");
        await writeFile(binPath, "bin-0.1.0");
        await chmod(binPath, 0o755);
        await createStore(dataDir, 9, "before-update");

        const fetchImpl = await createReleaseServer([{ tag: "v0.2.0", binary: "bin-0.2.0" }]);

        const actions: Array<WorkerAction> = [];
        let active = true;

        const worker = testWorker({
          status: (directory) =>
            Effect.sync(() => {
              actions.push("status");

              return {
                installed: true,
                active,
                file: join(directory, "test.plist"),
                log: join(directory, "worker.log"),
              };
            }),
          manage: (action) =>
            Effect.sync(() => {
              actions.push(action);

              if (action === "stop") {
                active = false;
              } else if (action === "start") {
                active = true;
              }

              return action;
            }),
        });

        const env: UpdateEnvironment = {
          repository: "poppet-bot/poppet",
          currentVersion: "0.1.0",
          isStandalone: true,
          executablePath: binPath,
          target: Effect.succeed("darwin-arm64"),
          fetch: fetchImpl,
          smokeTest: () => Effect.void,
          worker,
        };

        const updated = await Effect.runPromise(
          performUpdate(dataDir, { pre: false, restart }, env),
        );

        expect(updated.status).toBe("updated");
        expect(updated.previousVersion).toBe("0.1.0");
        expect(updated.version).toBe("0.2.0");
        expect(updated.workerRestarted).toBe(restart);
        expect(updated.storeBackedUp).toBe(true);
        expect(await readFile(binPath, "utf8")).toBe("bin-0.2.0");
        expect(actions).toEqual(restart ? ["status", "stop", "start", "status"] : ["status"]);
        actions.length = 0;

        // Simulate new post-update data without any schema migration.
        const db = new Database(join(dataDir, "store", "poppet.sqlite"));

        try {
          db.run("INSERT INTO notes (body) VALUES (?)", ["after-update"]);
        } finally {
          db.close();
        }

        const rolledBack = await Effect.runPromise(
          performRollback(
            dataDir,
            { restoreStore: false, restart },
            { ...env, currentVersion: "0.2.0" },
          ),
        );

        expect(rolledBack.restoredVersion).toBe("0.1.0");
        expect(rolledBack.storeRestored).toBe(false);
        expect(rolledBack.workerRestarted).toBe(restart);
        expect(actions).toEqual(restart ? ["status", "stop", "start"] : ["status"]);
        expect(await readFile(binPath, "utf8")).toBe("bin-0.1.0");
        expect(readStoreNotes(dataDir)).toEqual(["before-update", "after-update"]);

        // Second rollback should fail because only the 1 previous backup was kept and consumed.
        await expect(
          Effect.runPromise(performRollback(dataDir, { restoreStore: false, restart }, env)),
        ).rejects.toThrow(/No previous Poppet version is saved/u);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  );

  test("when rolling back across a forward SQLite migration, requires --restore-store and saves the current store aside", async () => {
    const dir = await mkdtemp(join(tmpdir(), "poppet-update-migration-"));

    try {
      const dataDir = join(dir, "data");
      const binPath = join(dir, "poppet");
      await writeFile(binPath, "bin-0.1.0");
      await chmod(binPath, 0o755);
      await createStore(dataDir, 9, "before-update");

      const fetchImpl = await createReleaseServer([{ tag: "v0.2.0", binary: "bin-0.2.0" }]);

      const env: UpdateEnvironment = {
        repository: "poppet-bot/poppet",
        currentVersion: "0.1.0",
        isStandalone: true,
        executablePath: binPath,
        target: Effect.succeed("darwin-arm64"),
        fetch: fetchImpl,
        smokeTest: () => Effect.void,
        worker: inactiveWorker(),
      };

      await Effect.runPromise(performUpdate(dataDir, { pre: false, restart: true }, env));

      // Simulate v0.2.0 running a new migration (10) and writing new data.
      await createStore(dataDir, 10, "after-migration");

      await expect(
        Effect.runPromise(
          performRollback(
            dataDir,
            { restoreStore: false, restart: true },
            { ...env, currentVersion: "0.2.0" },
          ),
        ),
      ).rejects.toThrow(/--restore-store/u);

      expect(await readFile(binPath, "utf8")).toBe("bin-0.2.0");

      const rolledBack = await Effect.runPromise(
        performRollback(
          dataDir,
          { restoreStore: true, restart: true },
          { ...env, currentVersion: "0.2.0" },
        ),
      );

      expect(rolledBack.restoredVersion).toBe("0.1.0");
      expect(rolledBack.storeRestored).toBe(true);
      expect(rolledBack.previousStoreCopy).not.toBeNull();
      expect(await readFile(binPath, "utf8")).toBe("bin-0.1.0");
      expect(readStoreNotes(dataDir)).toEqual(["before-update"]);

      const storeFiles = await readdir(join(dataDir, "store"));
      expect(storeFiles.some((name) => name.startsWith("poppet.sqlite.before-rollback."))).toBe(
        true,
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("when restarting the worker fails after an update, automatically rolls back to the previous binary", async () => {
    const dir = await mkdtemp(join(tmpdir(), "poppet-update-autorollback-"));

    try {
      const dataDir = join(dir, "data");
      const binPath = join(dir, "poppet");
      await writeFile(binPath, "bin-0.1.0");
      await chmod(binPath, 0o755);

      const fetchImpl = await createReleaseServer([{ tag: "v0.2.0", binary: "bin-0.2.0" }]);

      let startAttempts = 0;

      const worker = testWorker({
        status: (directory) =>
          Effect.succeed({
            installed: true,
            active: true,
            file: join(directory, "test.plist"),
            log: join(directory, "worker.log"),
          }),
        manage: (action) => {
          if (action === "stop") {
            return Effect.succeed("stopped");
          }

          if (action === "start") {
            startAttempts++;

            return startAttempts === 1
              ? Effect.fail(new WorkerError({ message: "new binary crashed on launch" }))
              : Effect.succeed("started");
          }

          return Effect.succeed(action);
        },
      });

      const env: UpdateEnvironment = {
        repository: "poppet-bot/poppet",
        currentVersion: "0.1.0",
        isStandalone: true,
        executablePath: binPath,
        target: Effect.succeed("darwin-arm64"),
        fetch: fetchImpl,
        smokeTest: () => Effect.void,
        worker,
      };

      await expect(
        Effect.runPromise(performUpdate(dataDir, { pre: false, restart: true }, env)),
      ).rejects.toThrow(/Rolled back automatically to v0\.1\.0/u);

      expect(await readFile(binPath, "utf8")).toBe("bin-0.1.0");
      expect(startAttempts).toBe(2);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("when not standalone or smoke testing fails, aborts before modifying the installed binary", async () => {
    const dir = await mkdtemp(join(tmpdir(), "poppet-update-guards-"));

    try {
      const dataDir = join(dir, "data");
      const binPath = join(dir, "poppet");
      await writeFile(binPath, "bin-0.1.0");
      await chmod(binPath, 0o755);

      const fetchImpl = await createReleaseServer([{ tag: "v0.2.0", binary: "bin-0.2.0" }]);

      const env: UpdateEnvironment = {
        repository: "poppet-bot/poppet",
        currentVersion: "0.1.0",
        isStandalone: false,
        executablePath: binPath,
        target: Effect.succeed("darwin-arm64"),
        fetch: fetchImpl,
        smokeTest: () => Effect.void,
        worker: inactiveWorker(),
      };

      await expect(
        Effect.runPromise(performUpdate(dataDir, { pre: false, restart: true }, env)),
      ).rejects.toThrow(/only supports standalone Poppet binaries/u);

      await expect(
        Effect.runPromise(
          performUpdate(
            dataDir,
            { pre: false, restart: true },
            {
              ...env,
              isStandalone: true,
              smokeTest: () => Effect.fail(new UpdateError({ message: "bad ELF header" })),
            },
          ),
        ),
      ).rejects.toThrow(/bad ELF header/u);

      expect(await readFile(binPath, "utf8")).toBe("bin-0.1.0");
      const files = await readdir(dir);
      expect(files).toEqual(["poppet"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
