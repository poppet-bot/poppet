import { mkdir } from "node:fs/promises";

import { Effect } from "effect";

import { WorkerError } from "#src/contract";
import type { WorkerAction, WorkerStatus } from "#src/contract";
import { prepareWorkerLog, readWorkerLogs, regularFileInfo } from "#src/logs";
import { createServiceFile } from "#src/service-file";

export interface WorkerManagerDriver {
  readonly file: string;
  readonly directory: string;
  readonly logs: string;
  readonly log: string;
  readonly fallbackMessage: string;
  readonly nullOnUnavailableStatus?: boolean;
  readonly inspect: (
    installed: boolean,
    signal: AbortSignal,
  ) => Promise<{
    readonly active: boolean;
    readonly beforeMutate?: (() => Promise<void>) | undefined;
  }>;
  readonly serviceContents: () => string;
  readonly stop: (active: boolean, signal: AbortSignal) => Promise<void>;
  readonly uninstall: (installed: boolean, active: boolean, signal: AbortSignal) => Promise<void>;
  readonly activate: (
    action: "install" | "start" | "restart",
    active: boolean,
    signal: AbortSignal,
  ) => Promise<void>;
}

export const runWorkerManager = (
  action: WorkerAction,
  driver: WorkerManagerDriver,
): Effect.Effect<WorkerStatus | string | null, WorkerError> => {
  const operation = Effect.tryPromise({
    try: async (signal) => {
      if (action === "logs") {
        return await readWorkerLogs(driver.log);
      }

      const installed = (await regularFileInfo(driver.file)) !== null;
      const { active, beforeMutate } = await driver.inspect(installed, signal);

      if (action === "status") {
        const status: WorkerStatus = {
          installed,
          active,
          file: driver.file,
          log: driver.log,
        };

        return status;
      }

      await beforeMutate?.();

      if (action === "stop" || action === "uninstall") {
        if (action === "uninstall") {
          await driver.uninstall(installed, active, signal);
        } else {
          await driver.stop(active, signal);
        }

        return action === "stop"
          ? "Worker stopped. It will start again at login; worker uninstall disables that."
          : "Worker uninstalled. Tasks, results, credentials, and logs were retained.";
      }

      if (action === "install") {
        if (installed) {
          throw new WorkerError({
            message:
              "This worker is already installed. Uninstall it before changing its saved settings.",
          });
        }

        await mkdir(driver.directory, { recursive: true });
        await prepareWorkerLog(driver.logs, driver.log);
        await createServiceFile(driver.file, driver.serviceContents());
      } else if (!installed) {
        throw new WorkerError({ message: "Install the worker first with worker install." });
      }

      await driver.activate(action, active, signal);

      return action === "restart"
        ? "Worker restarted. Check worker status for readiness."
        : "Worker started. It will run at login while this user is logged in. Check worker status for readiness.";
    },
    catch: (cause) =>
      cause instanceof WorkerError ? cause : new WorkerError({ message: driver.fallbackMessage }),
  });

  if (action === "status" && driver.nullOnUnavailableStatus) {
    return operation.pipe(
      Effect.catchIf(
        (error) => error.reason === "unavailable",
        () => Effect.succeed(null),
      ),
    );
  }

  return action === "status" || action === "logs"
    ? operation
    : operation.pipe(Effect.uninterruptible);
};
