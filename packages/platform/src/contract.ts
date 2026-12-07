import { Data, Schema } from "effect";

export const WorkerAction = Schema.Literals([
  "install",
  "start",
  "restart",
  "stop",
  "status",
  "logs",
  "uninstall",
]);

export type WorkerAction = typeof WorkerAction.Type;

export class WorkerError extends Data.TaggedError("WorkerError")<{
  readonly message: string;
  readonly reason?: "unavailable";
}> {}

export interface WorkerLaunch {
  readonly dataDirectory: string;
  readonly executable: string;
  readonly arguments: ReadonlyArray<string>;
  readonly workingDirectory: string;
  readonly environment: ReadonlyMap<string, string>;
}

export const WorkerStatus = Schema.Struct({
  installed: Schema.Boolean,
  active: Schema.Boolean,
  file: Schema.String,
  log: Schema.String,
});

export type WorkerStatus = typeof WorkerStatus.Type;

export type WorkerActionResult<A extends WorkerAction> = A extends "status"
  ? WorkerStatus | null
  : string;
