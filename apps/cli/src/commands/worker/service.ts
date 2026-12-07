import { homedir } from "node:os";
import { fileURLToPath } from "node:url";

import { WorkerError } from "@poppet/platform";
import type {
  WorkerAction,
  WorkerActionResult,
  WorkerLaunch,
  WorkerStatus,
} from "@poppet/platform";
import {
  manageWorker as manageLinuxWorker,
  userConfigHome as linuxConfigHome,
} from "@poppet/platform/linux";
import { manageWorker as manageMacOSWorker } from "@poppet/platform/macos";
import { Effect } from "effect";

import { backgroundWorkerFlag } from "#src/worker-background";

export const workerLaunch = (dataDirectory: string): WorkerLaunch => ({
  dataDirectory,
  executable: process.execPath,
  arguments: Bun.isStandaloneExecutable
    ? [backgroundWorkerFlag]
    : [fileURLToPath(new URL("../../worker-background.ts", import.meta.url)), "worker", "run"],
  workingDirectory: process.cwd(),
  environment: new Map([["POPPET_DATA_DIR", dataDirectory]]),
});

export function manageWorker<A extends WorkerAction>(
  action: A,
  dataDirectory: string,
): Effect.Effect<WorkerActionResult<A>, WorkerError>;
export function manageWorker(
  action: WorkerAction,
  dataDirectory: string,
): Effect.Effect<WorkerStatus | string | null, WorkerError> {
  return process.platform === "darwin"
    ? manageMacOSWorker(action, workerLaunch(dataDirectory), homedir())
    : process.platform === "linux"
      ? manageLinuxWorker(
          action,
          workerLaunch(dataDirectory),
          linuxConfigHome(homedir(), process.env.XDG_CONFIG_HOME),
        )
      : action === "status"
        ? Effect.succeed(null)
        : Effect.fail(
            new WorkerError({
              message:
                "Background worker management currently supports macOS and Linux with systemd. Use worker run and worker status on other platforms.",
            }),
          );
}
