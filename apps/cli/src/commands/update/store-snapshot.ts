import { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { chmod, copyFile, lstat, rename } from "node:fs/promises";
import { dirname, join } from "node:path";

import { acquireOwnerLock } from "@poppet/credentials/lock";
import { ensurePrivateDirectory, isMissingFile, unlinkIfPresent } from "@poppet/io";
import { Effect, Schema } from "effect";

import { UpdateError } from "#src/commands/update/errors";

export const migrationTables = [
  "effect_sql_migrations",
  "task_migrations",
  "memory_migrations",
  "web_chat_migrations",
  "gateway_migrations",
] as const;

export const SchemaVersions = Schema.Struct({
  effect_sql_migrations: Schema.optionalKey(Schema.Number),
  task_migrations: Schema.optionalKey(Schema.Number),
  memory_migrations: Schema.optionalKey(Schema.Number),
  web_chat_migrations: Schema.optionalKey(Schema.Number),
  gateway_migrations: Schema.optionalKey(Schema.Number),
});

export type SchemaVersions = typeof SchemaVersions.Type;

const storeDirectory = (dataDirectory: string) => join(dataDirectory, "store");
const storePath = (dataDirectory: string) => join(storeDirectory(dataDirectory), "poppet.sqlite");
const storeLockPath = (dataDirectory: string) => join(storeDirectory(dataDirectory), "owner.lock");

const fileExists = async (path: string) => {
  try {
    const info = await lstat(path);

    return info.isFile();
  } catch (cause) {
    if (isMissingFile(cause)) {
      return false;
    }

    throw cause;
  }
};

const readVersionsFromDatabase = (path: string): SchemaVersions => {
  const database = new Database(path, { readonly: true });

  try {
    const versions: Partial<Record<(typeof migrationTables)[number], number>> = {};

    for (const table of migrationTables) {
      const exists = database
        .query<{ readonly name: string }, [string]>(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
        )
        .get(table);

      if (exists === null) {
        continue;
      }

      const row = database
        .query<{ readonly latest: number | null }, []>(
          `SELECT MAX(migration_id) AS latest FROM "${table}"`,
        )
        .get();

      if (row !== null && row.latest !== null) {
        versions[table] = row.latest;
      }
    }

    return versions;
  } finally {
    database.close();
  }
};

const withStoreLock = <A>(
  dataDirectory: string,
  operation: () => Effect.Effect<A, UpdateError>,
): Effect.Effect<A, UpdateError> =>
  Effect.scoped(
    Effect.gen(function* () {
      const directory = storeDirectory(dataDirectory);

      yield* Effect.tryPromise({
        try: () => ensurePrivateDirectory(directory),
        catch: (cause) =>
          new UpdateError({ message: `Could not access store directory: ${String(cause)}` }),
      });

      yield* acquireOwnerLock(storeLockPath(dataDirectory)).pipe(
        Effect.mapError((error) =>
          error.reason === "busy"
            ? new UpdateError({
                message:
                  "Another Poppet process has the store open. Stop it before updating or rolling back.",
              })
            : new UpdateError({ message: `Could not lock the store: ${error.message}` }),
        ),
      );

      return yield* operation();
    }),
  );

export const readStoreSchemaVersions = (
  dataDirectory: string,
): Effect.Effect<SchemaVersions | null, UpdateError> =>
  Effect.tryPromise({
    try: async () => {
      const path = storePath(dataDirectory);

      if (!(await fileExists(path))) {
        return null;
      }

      return readVersionsFromDatabase(path);
    },
    catch: (cause) =>
      new UpdateError({ message: `Could not inspect store schema versions: ${String(cause)}` }),
  });

export const hasNewerMigrations = (
  current: SchemaVersions | null,
  baseline: SchemaVersions | null,
): boolean => {
  if (current === null) {
    return false;
  }

  for (const table of migrationTables) {
    const version = current[table] ?? 0;
    const previous = baseline?.[table] ?? 0;

    if (version > previous) {
      return true;
    }
  }

  return false;
};

const vacuumDatabase = async (sourcePath: string, destinationPath: string) => {
  const database = new Database(sourcePath, { readonly: true });

  try {
    database.query("VACUUM INTO ?").run(destinationPath);
  } finally {
    database.close();
  }

  await chmod(destinationPath, 0o600);
};

const replaceWithTemp = async (
  directory: string,
  destinationPath: string,
  write: (tempPath: string) => Promise<void>,
  beforeRename?: () => Promise<void>,
) => {
  const tempPath = join(directory, `.poppet.sqlite.${randomBytes(6).toString("hex")}.tmp`);

  try {
    await write(tempPath);
    await beforeRename?.();
    await rename(tempPath, destinationPath);
  } catch (cause) {
    await unlinkIfPresent(tempPath).catch(() => undefined);
    throw cause;
  }
};

export const snapshotStore = (
  dataDirectory: string,
  destinationPath: string,
): Effect.Effect<
  { readonly backedUp: boolean; readonly schemaVersions: SchemaVersions | null },
  UpdateError
> =>
  withStoreLock(dataDirectory, () =>
    Effect.tryPromise({
      try: async () => {
        const path = storePath(dataDirectory);

        if (!(await fileExists(path))) {
          await unlinkIfPresent(destinationPath);

          return { backedUp: false, schemaVersions: null };
        }

        const schemaVersions = readVersionsFromDatabase(path);
        const parent = dirname(destinationPath);
        await ensurePrivateDirectory(parent);

        await replaceWithTemp(parent, destinationPath, (tempPath) =>
          vacuumDatabase(path, tempPath),
        );

        return { backedUp: true, schemaVersions };
      },
      catch: (cause) =>
        cause instanceof UpdateError
          ? cause
          : new UpdateError({ message: `Could not back up the store: ${String(cause)}` }),
    }),
  );

export const restoreStoreSnapshot = (
  dataDirectory: string,
  snapshotPath: string,
): Effect.Effect<{ readonly previousStoreCopy: string | null }, UpdateError> =>
  withStoreLock(dataDirectory, () =>
    Effect.tryPromise({
      try: async () => {
        if (!(await fileExists(snapshotPath))) {
          throw new UpdateError({
            message: "No pre-update store snapshot is available to restore.",
          });
        }

        const path = storePath(dataDirectory);
        const directory = storeDirectory(dataDirectory);
        let previousStoreCopy: string | null = null;

        if (await fileExists(path)) {
          const stamp = new Date().toISOString().replaceAll(/[:.]/gu, "-");
          previousStoreCopy = join(directory, `poppet.sqlite.before-rollback.${stamp}`);
          await vacuumDatabase(path, previousStoreCopy);
        }

        await replaceWithTemp(
          directory,
          path,
          async (tempPath) => {
            await copyFile(snapshotPath, tempPath);
            await chmod(tempPath, 0o600);
          },
          async () => {
            for (const suffix of ["-wal", "-shm", "-journal"]) {
              await unlinkIfPresent(`${path}${suffix}`);
            }
          },
        );

        return { previousStoreCopy };
      },
      catch: (cause) =>
        cause instanceof UpdateError
          ? cause
          : new UpdateError({ message: `Could not restore the store snapshot: ${String(cause)}` }),
    }),
  );
