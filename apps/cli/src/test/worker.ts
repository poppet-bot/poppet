import type { WorkerAction, WorkerActionResult, WorkerError, WorkerStatus } from "@poppet/platform";
import { Effect } from "effect";

import type { manageWorker } from "#src/commands/worker/service";

export const testWorker = (handlers: {
  readonly status?: (dataDirectory: string) => Effect.Effect<WorkerStatus | null, WorkerError>;
  readonly manage?: (
    action: Exclude<WorkerAction, "status">,
    dataDirectory: string,
  ) => Effect.Effect<string, WorkerError>;
}): typeof manageWorker => {
  function worker<A extends WorkerAction>(
    action: A,
    dataDirectory: string,
  ): Effect.Effect<WorkerActionResult<A>, WorkerError>;
  function worker(
    action: WorkerAction,
    dataDirectory: string,
  ): Effect.Effect<WorkerStatus | string | null, WorkerError> {
    return action === "status"
      ? (handlers.status?.(dataDirectory) ?? Effect.die("Unexpected worker status call"))
      : (handlers.manage?.(action, dataDirectory) ??
          Effect.die(`Unexpected worker action: ${action}`));
  }

  return worker;
};
