import { Submission } from "@poppet/api/protocol";
import { Context, Effect, Layer, Option, Schema } from "effect";

const StorageKey = "poppet-submission";
const decodeSubmission = Schema.decodeUnknownSync(Schema.fromJsonString(Submission));
const encodeSubmission = Schema.encodeSync(Schema.fromJsonString(Submission));

export class PendingStorageError extends Schema.Error<PendingStorageError>("PendingStorageError")({
  message: Schema.String,
}) {}

export interface PendingStorageService {
  readonly load: () => Effect.Effect<Option.Option<Submission>, PendingStorageError>;
  readonly save: (submission: Submission) => Effect.Effect<void>;
  readonly clear: () => Effect.Effect<void>;
}

export class PendingStorage extends Context.Service<PendingStorage, PendingStorageService>()(
  "@poppet/web/PendingStorage",
) {
  static readonly layer = Layer.succeed(PendingStorage, {
    load: () =>
      Effect.try({
        try: () => {
          const saved = globalThis.sessionStorage.getItem(StorageKey);

          if (!saved) {
            return Option.none();
          }

          return Option.some(decodeSubmission(saved));
        },
        catch: () =>
          new PendingStorageError({
            message: "Could not restore this tab's unsent or unconfirmed message.",
          }),
      }),
    save: (submission) =>
      Effect.sync(() => {
        try {
          globalThis.sessionStorage.setItem(StorageKey, encodeSubmission(submission));
        } catch {
          // Storage may be unavailable or full in restricted browser contexts.
        }
      }),
    clear: () =>
      Effect.sync(() => {
        try {
          globalThis.sessionStorage.removeItem(StorageKey);
        } catch {
          // Storage may be unavailable or full in restricted browser contexts.
        }
      }),
  });
}

export interface ConfirmService {
  readonly ask: (message: string) => Effect.Effect<boolean>;
}

export class Confirm extends Context.Service<Confirm, ConfirmService>()("@poppet/web/Confirm") {
  static readonly layer = Layer.succeed(Confirm, {
    ask: (message) => Effect.sync(() => globalThis.confirm(message)),
  });
}

export interface RequestIdGeneratorService {
  readonly next: () => Effect.Effect<string>;
}

export class RequestIdGenerator extends Context.Service<
  RequestIdGenerator,
  RequestIdGeneratorService
>()("@poppet/web/RequestIdGenerator") {
  static readonly layer = Layer.succeed(RequestIdGenerator, {
    next: () => Effect.sync(() => crypto.randomUUID()),
  });
}
