import { readBoundedText } from "@poppet/io";
import type { defaultWebLimits } from "@poppet/io";
import { Cause, Data, Effect, Exit, Option, Schema } from "effect";
import type { Context } from "effect";

import { classifyApiFailure } from "#src/contract";
import type { ErrorCode, Failure } from "#src/protocol";

export const internalMessage =
  "Poppet could not complete this request. Check the worker logs and conversation before retrying.";

export class ListenerError extends Data.TaggedError("ListenerError")<{
  readonly status: number;
  readonly code: ErrorCode;
  readonly message: string;
}> {}

export const failure = (status: number, code: ErrorCode, message: string) =>
  Response.json({ code, message } satisfies Failure, { status });

export type Run = <A, E>(effect: Effect.Effect<A, E>) => Promise<A>;

export const runWith = (services: Context.Context<never>): Run => {
  const run: Run = async (effect) => {
    const exit = await Effect.runPromiseExitWith(services)(effect);

    if (Exit.isSuccess(exit)) {
      return exit.value;
    }

    const error = Option.getOrNull(Cause.findErrorOption(exit.cause));

    throw new ListenerError(
      classifyApiFailure(error) ?? { status: 500, code: "internal", message: internalMessage },
    );
  };

  return run;
};

export const readWithTimeout = <A>(
  request: Request,
  seconds: number,
  maxBytes: number,
  empty: A,
  reader: (
    stream: ReadableStream<Uint8Array>,
    limit: number,
    onTooLarge: () => Error,
    signal: AbortSignal,
  ) => Promise<A>,
  tooLargeMessage: string,
  timeoutMessage: string,
) => {
  if (request.body === null) {
    return Promise.resolve(empty);
  }

  const deadline = AbortSignal.timeout(seconds * 1000);
  const signal = AbortSignal.any([request.signal, deadline]);

  return reader(
    request.body,
    maxBytes,
    () =>
      new ListenerError({
        status: 413,
        code: "request_too_large",
        message: tooLargeMessage,
      }),
    signal,
  ).catch((cause: unknown) => {
    if (deadline.aborted) {
      throw new ListenerError({
        status: 408,
        code: "request_timeout",
        message: timeoutMessage,
      });
    }

    throw cause;
  });
};

// Reads a JSON body within the size and time limits, before any route decodes it.
export const readBody = async (request: Request, limits: typeof defaultWebLimits) => {
  if (request.headers.get("content-type") !== "application/json") {
    throw new ListenerError({
      status: 415,
      code: "unsupported_media_type",
      message: "Expected application/json.",
    });
  }

  return readWithTimeout(
    request,
    limits.requestSeconds,
    limits.bodyBytes,
    "",
    readBoundedText,
    "Request too large.",
    "Request timed out.",
  );
};

export const decodeBody = <A>(text: string, schema: Schema.Codec<A, string | object>) => {
  const value = Schema.decodeUnknownOption(Schema.fromJsonString(schema), {
    onExcessProperty: "error",
  })(text);

  if (Option.isNone(value)) {
    throw new ListenerError({ status: 400, code: "invalid_request", message: "Invalid request." });
  }

  return value.value;
};
