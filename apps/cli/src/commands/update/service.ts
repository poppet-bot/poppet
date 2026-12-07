import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import {
  access,
  chmod,
  copyFile,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";

import {
  ensurePrivateDirectory,
  readProtectedFile,
  timeoutSeconds,
  unlinkIfPresent,
  writeFileAtomic,
} from "@poppet/io";
import { Effect, Schema } from "effect";

import { UpdateError } from "#src/commands/update/errors";
import {
  compareVersions,
  defaultRepository,
  detectTarget,
  downloadArchiveAndVerify,
  extractPoppetBinary,
  fetchReleaseByTag,
  fetchReleases,
  formatTag,
  isPrereleaseVersion,
  normalizeVersion,
  parseVersion,
  ReleaseTarget,
  selectLatestRelease,
  sha256Hex,
} from "#src/commands/update/release";
import type { FetchLike, ReleaseRecord } from "#src/commands/update/release";
import {
  hasNewerMigrations,
  readStoreSchemaVersions,
  restoreStoreSnapshot,
  SchemaVersions,
  snapshotStore,
} from "#src/commands/update/store-snapshot";
import type { manageWorker } from "#src/commands/worker/service";
import { poppetVersion } from "#src/version";

const UpdateManifest = Schema.Struct({
  version: Schema.String,
  target: ReleaseTarget,
  sha256: Schema.String,
  backedUpAt: Schema.Number,
  executablePath: Schema.String,
  storeBackedUp: Schema.Boolean,
  schemaVersions: Schema.NullOr(SchemaVersions),
});

const UpdateManifestJson = Schema.fromJsonString(UpdateManifest);

export type UpdateManifest = typeof UpdateManifest.Type;

export const UpdateCheckResult = Schema.Struct({
  currentVersion: Schema.String,
  latestVersion: Schema.NullOr(Schema.String),
  target: ReleaseTarget,
  updateAvailable: Schema.Boolean,
  prerelease: Schema.Boolean,
  standalone: Schema.Boolean,
  executablePath: Schema.String,
  rollbackAvailable: Schema.Boolean,
  rollbackVersion: Schema.NullOr(Schema.String),
});

export type UpdateCheckResult = typeof UpdateCheckResult.Type;

export const UpdateApplyResult = Schema.Struct({
  status: Schema.Literals(["updated", "up-to-date"]),
  previousVersion: Schema.String,
  version: Schema.String,
  target: ReleaseTarget,
  executablePath: Schema.String,
  workerRestarted: Schema.Boolean,
  storeBackedUp: Schema.Boolean,
});

export type UpdateApplyResult = typeof UpdateApplyResult.Type;

export const UpdateRollbackResult = Schema.Struct({
  previousVersion: Schema.String,
  restoredVersion: Schema.String,
  target: ReleaseTarget,
  executablePath: Schema.String,
  workerRestarted: Schema.Boolean,
  storeRestored: Schema.Boolean,
  previousStoreCopy: Schema.NullOr(Schema.String),
});

export type UpdateRollbackResult = typeof UpdateRollbackResult.Type;

export interface UpdateEnvironment {
  readonly repository: string;
  readonly currentVersion: string;
  readonly isStandalone: boolean;
  readonly executablePath: string;
  readonly target: Effect.Effect<ReleaseTarget, UpdateError>;
  readonly fetch: FetchLike;
  readonly smokeTest: (binaryPath: string) => Effect.Effect<void, UpdateError>;
  readonly worker: typeof manageWorker;
}

export const defaultSmokeTest = (binaryPath: string): Effect.Effect<void, UpdateError> =>
  Effect.gen(function* () {
    const timeoutMs = (yield* timeoutSeconds("updateVerifySeconds")) * 1000;

    return yield* Effect.tryPromise({
      try: async () => {
        const subprocess = Bun.spawn([binaryPath, "--version"], {
          stdin: "ignore",
          stdout: "ignore",
          stderr: "pipe",
          timeout: timeoutMs,
          killSignal: "SIGKILL",
        });

        const exitCode = await subprocess.exited;

        if (exitCode !== 0) {
          const stderr = await new Response(subprocess.stderr).text().catch(() => "");

          throw new UpdateError({
            message: `Downloaded binary failed verification (exit ${exitCode})${stderr.trim() ? `: ${stderr.trim()}` : "."}`,
          });
        }
      },
      catch: (cause) =>
        cause instanceof UpdateError
          ? cause
          : new UpdateError({
              message: `Downloaded binary failed verification: ${String(cause)}`,
            }),
    });
  });

export const defaultUpdateEnvironment = (worker: typeof manageWorker): UpdateEnvironment => ({
  repository: defaultRepository,
  currentVersion: poppetVersion,
  isStandalone: Bun.isStandaloneExecutable,
  executablePath: process.execPath,
  target: detectTarget(),
  fetch,
  smokeTest: defaultSmokeTest,
  worker,
});

const backupDirectory = (dataDirectory: string) => join(dataDirectory, "updates", "previous");

const backupBinaryPath = (dataDirectory: string) => join(backupDirectory(dataDirectory), "poppet");

const backupStorePath = (dataDirectory: string) =>
  join(backupDirectory(dataDirectory), "poppet.sqlite");

const backupManifestPath = (dataDirectory: string) =>
  join(backupDirectory(dataDirectory), "manifest.json");

const readBackupManifest = (
  dataDirectory: string,
): Effect.Effect<UpdateManifest | null, UpdateError> =>
  Effect.gen(function* () {
    const path = backupManifestPath(dataDirectory);

    const text = yield* Effect.tryPromise({
      try: () => readProtectedFile(path, { maxBytes: 65_536, ownerWriteOnly: true }),
      catch: () =>
        new UpdateError({
          message: `Could not read update backup metadata at ${path}.`,
        }),
    });

    if (text === null) {
      return null;
    }

    return yield* Schema.decodeUnknownEffect(UpdateManifestJson)(text).pipe(
      Effect.mapError(
        () =>
          new UpdateError({
            message: `Update backup metadata at ${path} is corrupted or has an invalid format.`,
          }),
      ),
    );
  });

const resolveWritableExecutable = (executablePath: string): Effect.Effect<string, UpdateError> =>
  Effect.tryPromise({
    try: async () => {
      const resolved = await realpath(executablePath);
      await access(dirname(resolved), constants.W_OK);

      return resolved;
    },
    catch: (cause) =>
      new UpdateError({
        message: `Cannot write to the Poppet installation directory for ${executablePath}: ${String(cause)}`,
      }),
  });

const stageBinaryNextTo = (
  targetExecutable: string,
  bytes: Uint8Array,
): Effect.Effect<string, UpdateError> =>
  Effect.tryPromise({
    try: async () => {
      const stagedPath = join(
        dirname(targetExecutable),
        `.poppet.update.${randomBytes(6).toString("hex")}.tmp`,
      );

      await writeFile(stagedPath, bytes, { mode: 0o755 });
      await chmod(stagedPath, 0o755);

      return stagedPath;
    },
    catch: (cause) =>
      new UpdateError({ message: `Could not stage the new binary: ${String(cause)}` }),
  });

const stageFileCopyNextTo = (
  targetExecutable: string,
  sourcePath: string,
): Effect.Effect<string, UpdateError> =>
  Effect.tryPromise({
    try: async () => {
      const stagedPath = join(
        dirname(targetExecutable),
        `.poppet.rollback.${randomBytes(6).toString("hex")}.tmp`,
      );

      await copyFile(sourcePath, stagedPath);
      await chmod(stagedPath, 0o755);

      return stagedPath;
    },
    catch: (cause) =>
      new UpdateError({ message: `Could not stage the backup binary: ${String(cause)}` }),
  });

const saveBackupBinary = (
  sourceExecutable: string,
  destinationPath: string,
): Effect.Effect<string, UpdateError> =>
  Effect.tryPromise({
    try: async () => {
      const parent = dirname(destinationPath);
      await ensurePrivateDirectory(parent);
      const bytes = await readFile(sourceExecutable);
      const digest = sha256Hex(bytes);
      const tempPath = join(parent, `.poppet.backup.${randomBytes(6).toString("hex")}.tmp`);

      try {
        await writeFile(tempPath, bytes, { mode: 0o755 });
        await chmod(tempPath, 0o755);
        await rename(tempPath, destinationPath);
      } catch (cause) {
        await unlinkIfPresent(tempPath).catch(() => undefined);
        throw cause;
      }

      return digest;
    },
    catch: (cause) =>
      new UpdateError({ message: `Could not back up the current binary: ${String(cause)}` }),
  });

const inspectWorkerActive = (
  worker: typeof manageWorker,
  dataDirectory: string,
): Effect.Effect<boolean, UpdateError> =>
  worker("status", dataDirectory).pipe(
    Effect.map((status) => status?.active === true),
    Effect.catch((error) =>
      error.reason === "unavailable"
        ? Effect.succeed(false)
        : Effect.fail(
            new UpdateError({ message: `Could not check worker status: ${error.message}` }),
          ),
    ),
  );

const shouldIncludePrereleases = (currentVersion: string, explicitPre: boolean) => {
  if (explicitPre) {
    return true;
  }

  const normalized = normalizeVersion(currentVersion);

  return normalized !== "0.0.0-dev" && isPrereleaseVersion(normalized);
};

const resolveTargetRelease = (
  env: UpdateEnvironment,
  options: { readonly pre: boolean; readonly version?: string | undefined },
): Effect.Effect<ReleaseRecord | null, UpdateError> => {
  if (options.version !== undefined) {
    if (parseVersion(options.version) === null) {
      return Effect.fail(
        new UpdateError({
          message: `Invalid version "${options.version}". Use a SemVer tag such as v0.1.0 or 0.1.0.`,
        }),
      );
    }

    return fetchReleaseByTag(env.repository, options.version, env.fetch);
  }

  return fetchReleases(env.repository, env.fetch).pipe(
    Effect.map((releases) =>
      selectLatestRelease(releases, shouldIncludePrereleases(env.currentVersion, options.pre)),
    ),
  );
};

export const checkForUpdate = (
  dataDirectory: string,
  options: { readonly pre: boolean; readonly version?: string | undefined },
  env: UpdateEnvironment,
): Effect.Effect<UpdateCheckResult, UpdateError> =>
  Effect.gen(function* () {
    const target = yield* env.target;
    const manifest = yield* readBackupManifest(dataDirectory);
    const release = yield* resolveTargetRelease(env, options);
    const current = normalizeVersion(env.currentVersion);
    const latest = release === null ? null : normalizeVersion(release.tag_name);

    const updateAvailable =
      latest !== null &&
      (options.version !== undefined
        ? latest !== current
        : (compareVersions(latest, current) ?? 1) > 0);

    return {
      currentVersion: current,
      latestVersion: latest,
      target,
      updateAvailable,
      prerelease: release !== null && (release.prerelease || isPrereleaseVersion(release.tag_name)),
      standalone: env.isStandalone,
      executablePath: env.executablePath,
      rollbackAvailable: manifest !== null,
      rollbackVersion: manifest?.version ?? null,
    };
  });

export const performUpdate = (
  dataDirectory: string,
  options: {
    readonly pre: boolean;
    readonly version?: string | undefined;
    readonly restart: boolean;
  },
  env: UpdateEnvironment,
): Effect.Effect<UpdateApplyResult, UpdateError> =>
  Effect.gen(function* () {
    if (!env.isStandalone) {
      return yield* new UpdateError({
        message:
          "poppet update only supports standalone Poppet binaries. Update a source checkout with git pull and bun install.",
      });
    }

    const target = yield* env.target;
    const executablePath = yield* resolveWritableExecutable(env.executablePath);
    const release = yield* resolveTargetRelease(env, options);

    if (release === null) {
      return yield* new UpdateError({
        message: options.pre
          ? "No published Poppet releases were found on GitHub."
          : "No stable Poppet releases were found on GitHub. Pass --pre to include prereleases.",
      });
    }

    const current = normalizeVersion(env.currentVersion);
    const next = normalizeVersion(release.tag_name);

    if (next === current) {
      return {
        status: "up-to-date" as const,
        previousVersion: current,
        version: next,
        target,
        executablePath,
        workerRestarted: false,
        storeBackedUp: false,
      };
    }

    if (options.version === undefined) {
      const order = compareVersions(next, current);

      if (order !== null && order < 0) {
        return {
          status: "up-to-date" as const,
          previousVersion: current,
          version: current,
          target,
          executablePath,
          workerRestarted: false,
          storeBackedUp: false,
        };
      }
    }

    const { bytes: archiveBytes } = yield* downloadArchiveAndVerify(release, target, env.fetch);
    const newBinary = yield* extractPoppetBinary(archiveBytes);
    const stagedPath = yield* stageBinaryNextTo(executablePath, newBinary);

    const cleanupStaged = Effect.tryPromise({
      try: () => unlinkIfPresent(stagedPath),
      catch: () => undefined,
    }).pipe(Effect.ignore);

    return yield* Effect.gen(function* () {
      yield* env.smokeTest(stagedPath);

      const wasActive = yield* inspectWorkerActive(env.worker, dataDirectory);
      let workerStopped = false;

      if (wasActive && options.restart) {
        yield* env
          .worker("stop", dataDirectory)
          .pipe(
            Effect.mapError(
              (error) =>
                new UpdateError({ message: `Could not stop the worker: ${error.message}` }),
            ),
          );
        workerStopped = true;
      }

      const previousBinaryPath = backupBinaryPath(dataDirectory);
      const previousStorePath = backupStorePath(dataDirectory);
      const previousSha256 = yield* saveBackupBinary(executablePath, previousBinaryPath);
      const storeBackup = yield* snapshotStore(dataDirectory, previousStorePath);

      const manifest: UpdateManifest = {
        version: current,
        target,
        sha256: previousSha256,
        backedUpAt: Date.now(),
        executablePath,
        storeBackedUp: storeBackup.backedUp,
        schemaVersions: storeBackup.schemaVersions,
      };

      yield* Effect.tryPromise({
        try: () =>
          writeFileAtomic(
            backupManifestPath(dataDirectory),
            `${JSON.stringify(manifest, null, 2)}\n`,
          ),
        catch: (cause) =>
          new UpdateError({ message: `Could not write update backup metadata: ${String(cause)}` }),
      });

      yield* Effect.tryPromise({
        try: () => rename(stagedPath, executablePath),
        catch: (cause) =>
          new UpdateError({ message: `Could not replace ${executablePath}: ${String(cause)}` }),
      });

      if (workerStopped) {
        yield* env.worker("start", dataDirectory).pipe(
          Effect.andThen(inspectWorkerActive(env.worker, dataDirectory)),
          Effect.flatMap((active) =>
            active
              ? Effect.void
              : Effect.fail(
                  new UpdateError({
                    message: "Worker did not become active after restarting with the new binary.",
                  }),
                ),
          ),
          Effect.mapError((error) =>
            error instanceof UpdateError
              ? error
              : new UpdateError({ message: `Could not restart the worker: ${error.message}` }),
          ),
          Effect.catch((restartError) =>
            Effect.gen(function* () {
              const rollbackPath = yield* stageFileCopyNextTo(executablePath, previousBinaryPath);

              yield* Effect.tryPromise({
                try: () => rename(rollbackPath, executablePath),
                catch: (cause) =>
                  new UpdateError({
                    message: `Update failed (${restartError.message}) and automatic rollback could not restore ${executablePath}: ${String(cause)}`,
                  }),
              });

              const currentSchemas = yield* readStoreSchemaVersions(dataDirectory).pipe(
                Effect.orElseSucceed(() => null),
              );

              if (
                storeBackup.backedUp &&
                hasNewerMigrations(currentSchemas, storeBackup.schemaVersions)
              ) {
                yield* restoreStoreSnapshot(dataDirectory, previousStorePath).pipe(Effect.ignore);
              }

              yield* env.worker("start", dataDirectory).pipe(Effect.ignore);

              return yield* new UpdateError({
                message: `${restartError.message} Rolled back automatically to ${formatTag(current)}.`,
              });
            }),
          ),
        );
      }

      return {
        status: "updated" as const,
        previousVersion: current,
        version: next,
        target,
        executablePath,
        workerRestarted: workerStopped,
        storeBackedUp: storeBackup.backedUp,
      };
    }).pipe(Effect.ensuring(cleanupStaged));
  });

export const performRollback = (
  dataDirectory: string,
  options: { readonly restoreStore: boolean; readonly restart: boolean },
  env: UpdateEnvironment,
): Effect.Effect<UpdateRollbackResult, UpdateError> =>
  Effect.gen(function* () {
    if (!env.isStandalone) {
      return yield* new UpdateError({
        message: "poppet update rollback only supports standalone Poppet binaries.",
      });
    }

    const manifest = yield* readBackupManifest(dataDirectory);

    if (manifest === null) {
      return yield* new UpdateError({
        message: "No previous Poppet version is saved for rollback.",
      });
    }

    const previousBinaryPath = backupBinaryPath(dataDirectory);

    const backupBytes = yield* Effect.tryPromise({
      try: () => readFile(previousBinaryPath),
      catch: () =>
        new UpdateError({
          message: `The saved rollback binary at ${previousBinaryPath} is missing.`,
        }),
    });

    if (sha256Hex(backupBytes) !== manifest.sha256) {
      return yield* new UpdateError({
        message: "The saved rollback binary failed checksum verification.",
      });
    }

    const executablePath = yield* resolveWritableExecutable(env.executablePath);
    const currentVersions = yield* readStoreSchemaVersions(dataDirectory);
    const needsStoreRestore = hasNewerMigrations(currentVersions, manifest.schemaVersions);

    if (needsStoreRestore && !options.restoreStore) {
      return yield* new UpdateError({
        message: `The conversation store was migrated after updating from ${formatTag(manifest.version)}. Re-run with "poppet update rollback --restore-store" to restore the pre-update store snapshot (a backup of the current store will be saved first).`,
      });
    }

    if (options.restoreStore && !manifest.storeBackedUp) {
      return yield* new UpdateError({
        message: "No pre-update store snapshot was saved with this backup.",
      });
    }

    const stagedPath = yield* stageFileCopyNextTo(executablePath, previousBinaryPath);

    const cleanupStaged = Effect.tryPromise({
      try: () => unlinkIfPresent(stagedPath),
      catch: () => undefined,
    }).pipe(Effect.ignore);

    return yield* Effect.gen(function* () {
      yield* env.smokeTest(stagedPath);

      const wasActive = yield* inspectWorkerActive(env.worker, dataDirectory);
      let workerStopped = false;

      if (wasActive && options.restart) {
        yield* env
          .worker("stop", dataDirectory)
          .pipe(
            Effect.mapError(
              (error) =>
                new UpdateError({ message: `Could not stop the worker: ${error.message}` }),
            ),
          );
        workerStopped = true;
      }

      let previousStoreCopy: string | null = null;
      let storeRestored = false;

      if (options.restoreStore) {
        const restored = yield* restoreStoreSnapshot(dataDirectory, backupStorePath(dataDirectory));
        previousStoreCopy = restored.previousStoreCopy;
        storeRestored = true;
      }

      yield* Effect.tryPromise({
        try: () => rename(stagedPath, executablePath),
        catch: (cause) =>
          new UpdateError({ message: `Could not restore ${executablePath}: ${String(cause)}` }),
      });

      if (workerStopped) {
        yield* env.worker("start", dataDirectory).pipe(
          Effect.mapError(
            (error) =>
              new UpdateError({
                message: `Restored ${formatTag(manifest.version)}, but could not restart the worker: ${error.message}`,
              }),
          ),
        );
      }

      yield* Effect.tryPromise({
        try: () => rm(backupDirectory(dataDirectory), { recursive: true, force: true }),
        catch: () => undefined,
      }).pipe(Effect.ignore);

      return {
        previousVersion: normalizeVersion(env.currentVersion),
        restoredVersion: manifest.version,
        target: manifest.target,
        executablePath,
        workerRestarted: workerStopped,
        storeRestored,
        previousStoreCopy,
      };
    }).pipe(Effect.ensuring(cleanupStaged));
  });
