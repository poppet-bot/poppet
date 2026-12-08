import { Effect, Schedule, Schema } from "effect";

import { OwnerLockError } from "#src/lock";
import { protectedFiles } from "#src/records";

export const protectedJsonStore = <
  Name extends string,
  S extends Schema.Top & { readonly DecodingServices: never; readonly EncodingServices: never },
  E,
>(options: {
  readonly directory: string;
  readonly maxBytes: number;
  readonly nameSchema: Schema.Top & { readonly Type: Name; readonly DecodingServices: never };
  readonly valueSchema: S;
  readonly ownerOf: (value: S["Type"]) => string;
  readonly failure: (name: Name) => E;
  readonly lockRetry: { readonly delay: "20 millis" | "50 millis"; readonly times: number };
}) => {
  const files = protectedFiles(options.directory, options.failure, options.maxBytes);
  const Saved = Schema.fromJsonString(options.valueSchema);

  const checked = (name: Name) =>
    Schema.decodeUnknownEffect(options.nameSchema)(name).pipe(
      Effect.mapError(() => options.failure(name)),
    );

  const loadUnchecked = (name: Name) =>
    Effect.gen(function* () {
      const contents = yield* files.read(name);

      if (contents === null) {
        return null;
      }

      const saved = yield* Schema.decodeUnknownEffect(Saved, { onExcessProperty: "error" })(
        contents,
      ).pipe(Effect.mapError(() => options.failure(name)));

      if (options.ownerOf(saved) !== name) {
        return yield* Effect.fail(options.failure(name));
      }

      return saved;
    });

  const withLock = <A, E2, R>(name: Name, body: Effect.Effect<A, E2, R>) =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* checked(name);
        yield* files.lock(name).pipe(
          Effect.retry({
            while: (error) => error instanceof OwnerLockError && error.reason === "busy",
            schedule: Schedule.spaced(options.lockRetry.delay),
            times: options.lockRetry.times,
          }),
          Effect.mapError(() => options.failure(name)),
        );

        return yield* body;
      }),
    );

  const writeEncoded = (name: Name, value: S["Type"] | null) =>
    Effect.gen(function* () {
      const contents =
        value === null
          ? null
          : yield* Schema.encodeEffect(Saved)(value).pipe(
              Effect.mapError(() => options.failure(name)),
            );

      yield* files.write(name, contents).pipe(Effect.uninterruptible);
    });

  return {
    read: (name: Name) => checked(name).pipe(Effect.andThen(loadUnchecked(name))),
    replace: (name: Name, value: S["Type"] | null) => withLock(name, writeEncoded(name, value)),
    update: <E2, R>(
      name: Name,
      change: (current: S["Type"] | null) => Effect.Effect<S["Type"] | null, E2, R>,
    ) =>
      withLock(
        name,
        Effect.gen(function* () {
          const next = yield* change(yield* loadUnchecked(name));
          yield* writeEncoded(name, next);

          return next;
        }),
      ),
  };
};
