import { describe, expect, test } from "bun:test";

import { ProviderError, RequestTiming } from "@poppet/provider";
import type { HttpFetch } from "@poppet/provider";
import { Effect, Fiber, Redacted, Schema } from "effect";
import { TestClock } from "effect/testing";

import {
  createCatalogCache,
  credentialCacheKey,
  fetchModelCatalog,
} from "#src/protocol/openai-compatible";

const Catalog = Schema.Struct({
  data: Schema.Array(Schema.Struct({ id: Schema.NonEmptyString })),
});

const noopHttp: HttpFetch = async () => new Response();

describe("catalog protocol helpers", () => {
  test("when catalog discovery times out, aborts its stalled body", async () => {
    const reading = Promise.withResolvers<void>();
    const signals: Array<AbortSignal> = [];

    const http: HttpFetch = async (input, init) => {
      const incoming =
        input instanceof Request ? new Request(input, init) : new Request(input.toString(), init);

      signals.push(incoming.signal);

      const body = new ReadableStream<Uint8Array>({
        start: (controller) => {
          controller.enqueue(new TextEncoder().encode('{"data":['));
          incoming.signal.addEventListener(
            "abort",
            () => controller.error(new DOMException("Aborted", "AbortError")),
            { once: true },
          );
        },
        pull: () => {
          reading.resolve();
        },
      });

      return new Response(body, { headers: { "Content-Type": "application/json" } });
    };

    const failure = await Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* fetchModelCatalog({
          provider: "openrouter",
          label: "Test",
          url: "https://provider.invalid/v1/models",
          http,
          headers: {},
          schema: Catalog,
          failure: () =>
            new ProviderError({
              provider: "openrouter",
              reason: "temporary",
              message: "Failed.",
            }),
        }).pipe(
          Effect.match({ onSuccess: () => null, onFailure: (error) => error }),
          Effect.forkChild,
        );

        yield* Effect.promise(() => reading.promise);
        yield* TestClock.adjust("30 seconds");

        return yield* Fiber.join(fiber);
      }).pipe(Effect.provide(TestClock.layer())),
    );

    expect(failure).toMatchObject({
      reason: "temporary",
      message: "Test model discovery timed out.",
    });
    expect(signals[0]?.aborted).toBe(true);
  });

  test("when caching catalogs, shares concurrent lookups, expires after 60s, isolates keys, and keeps cache on refresh failure", async () => {
    const cache = createCatalogCache<{ readonly slug: string }>((model) => model.slug);
    const timings: Array<{ cached?: boolean }> = [];
    let reads = 0;
    let fail = true;

    const load = Effect.suspend(() => {
      reads++;

      return fail
        ? Effect.fail(
            new ProviderError({
              provider: "openrouter",
              reason: "temporary",
              message: "Catalog unavailable.",
            }),
          )
        : Effect.succeed([{ slug: "model-a" }]);
    });

    await Effect.runPromise(
      Effect.gen(function* () {
        const keyA = credentialCacheKey("test", Redacted.make("secret-a"));
        const keyB = credentialCacheKey("test", Redacted.make("secret-b"));
        const readA = cache({ http: noopHttp, key: keyA, load });
        const readB = cache({ http: noopHttp, key: keyB, load });

        expect(yield* readA("model-a").pipe(Effect.isFailure)).toBe(true);
        fail = false;

        yield* Effect.all([readA("model-a"), readA("model-a")], { concurrency: 2 });
        expect(reads).toBe(2);

        yield* TestClock.adjust("59999 millis");
        yield* readA("model-a");
        expect(reads).toBe(2);

        yield* TestClock.adjust("1 millis");
        yield* readA("model-a");
        expect(reads).toBe(3);

        yield* readB("model-a");
        expect(reads).toBe(4);

        yield* readA();
        expect(reads).toBe(5);

        fail = true;
        expect(yield* readA().pipe(Effect.isFailure)).toBe(true);
        yield* readA("model-a");
        expect(reads).toBe(6);

        expect(yield* readA("missing-model").pipe(Effect.isFailure)).toBe(true);
        expect(reads).toBe(7);
      }).pipe(
        Effect.provide(TestClock.layer()),
        Effect.provideService(RequestTiming, {
          record: (timing) =>
            Effect.sync(() => {
              timings.push(timing);
            }),
        }),
      ),
    );

    expect(timings.some((timing) => timing.cached === true)).toBe(true);
    expect(JSON.stringify(timings)).not.toContain("secret-a");
  });
});
