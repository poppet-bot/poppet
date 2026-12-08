import { timeoutOrFail } from "@poppet/io";
import type { HttpFetch, ProviderError } from "@poppet/provider";
import { Effect, Schema } from "effect";

import { chatGPTError } from "#src/connection";

export const networkError = () =>
  chatGPTError(
    "temporary",
    "Could not contact OpenAI. Retry later; existing credentials were retained.",
  );

export const request = (http: HttpFetch, url: string, init?: RequestInit) =>
  Effect.gen(function* () {
    const controller = yield* Effect.acquireRelease(
      Effect.sync(() => new AbortController()),
      (owned) => Effect.sync(() => owned.abort()),
    );

    return yield* Effect.tryPromise({
      try: (signal) =>
        http(url, {
          ...init,
          signal: AbortSignal.any([signal, controller.signal]),
          redirect: "error",
        }),
      catch: networkError,
    });
  }).pipe(timeoutOrFail("providerOAuthSeconds", networkError));

export const readJson = <S extends Schema.Top>(
  response: Response,
  schema: S,
  invalid: () => ProviderError,
) =>
  Effect.tryPromise({
    try: () => response.json(),
    catch: (cause) => (cause instanceof SyntaxError ? invalid() : networkError()),
  }).pipe(
    Effect.flatMap((body) =>
      Schema.decodeUnknownEffect(schema)(body).pipe(Effect.mapError(invalid)),
    ),
  );
