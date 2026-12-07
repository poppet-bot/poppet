import { Data } from "effect";

export class UpdateError extends Data.TaggedError("UpdateError")<{
  readonly message: string;
}> {}
