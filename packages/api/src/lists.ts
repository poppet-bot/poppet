import { createHash } from "node:crypto";

import { timeout } from "@poppet/io";
import { Lists, ListsLive } from "@poppet/lists";
import { parseDestination, StoreError } from "@poppet/store";
import { TaskDestinations } from "@poppet/tasks";
import { Context, Layer, Effect, Option } from "effect";
import { SqlClient } from "effect/sql";

import { Conflict, InvalidRequest } from "#src/contract";
import type { ListUpdate } from "#src/protocol";

const invalid = (message: string) => new InvalidRequest({ code: "invalid_request", message });

const makeListApi = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const service = yield* Lists;
  const destinations = Option.getOrNull(yield* Effect.serviceOption(TaskDestinations));
  const duration = yield* timeout("taskOperationSeconds");

  const read = service.snapshot.pipe(
    Effect.map((data) => ({
      ...data,
      revision: createHash("sha256").update(JSON.stringify(data)).digest("hex"),
    })),
  );

  return {
    read: sql.withTransaction(read),
    update: (update: ListUpdate) =>
      Effect.gen(function* () {
        const to = "delivery" in update.change ? update.change.delivery : null;
        const target = to === null ? null : parseDestination(to);

        if (to !== null && target === null) {
          return yield* Effect.fail(
            invalid("Enter delivery as <gateway> or <gateway>:<conversation-id>."),
          );
        }

        const destination =
          target && destinations
            ? yield* destinations.resolve(target.adapter, target.conversationId).pipe(
                Effect.mapError((error) => invalid(error.message)),
                Effect.timeoutOrElse({
                  duration,
                  orElse: () => Effect.fail(invalid("Destination lookup timed out.")),
                }),
              )
            : null;

        return yield* sql
          .withTransaction(
            Effect.gen(function* () {
              const board = yield* read;

              if (update.revision !== board.revision) {
                return yield* Effect.fail(
                  new Conflict({
                    code: "lists_changed",
                    message: "Lists changed elsewhere. Reload lists before saving again.",
                  }),
                );
              }

              yield* service.run(update.change, destination);

              return yield* read;
            }),
          )
          .pipe(
            Effect.mapError((error) =>
              error instanceof StoreError && error.reason === "invalid-request"
                ? invalid(error.message)
                : error,
            ),
          );
      }),
  };
});

export class ListApi extends Context.Service<ListApi, Effect.Success<typeof makeListApi>>()(
  "poppet/ListApi",
) {}

export const ListApiLive = Layer.effect(ListApi, makeListApi).pipe(Layer.provide(ListsLive));
