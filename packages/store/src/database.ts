import { constants } from "node:fs";
import { join } from "node:path";

import { SqliteClient } from "@effect/sql-sqlite-bun";
import { AppConfig } from "@poppet/config";
import { acquireOwnerLock } from "@poppet/credentials/lock";
import { ensurePrivateDirectory, isMissingFile, openProtectedFile } from "@poppet/io";
import { Context, Effect, Layer, String as Str } from "effect";
import { Reactivity } from "effect/reactivity";
import { SqlClient } from "effect/sql";

import { StoreError, storageFailure } from "#src/errors";
import { migrate, storeSchema } from "#src/migrations";

export class StoreDatabase extends Context.Service<StoreDatabase, { readonly path: string }>()(
  "poppet/StoreDatabase",
) {}

const checkOrigin = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const ledger = yield* sql`SELECT name FROM sqlite_master WHERE name = ${storeSchema.table}`;
  const tables = yield* sql`SELECT name FROM sqlite_master WHERE type = 'table'`;

  if (ledger.length === 0 && tables.length > 0) {
    return yield* new StoreError({
      reason: "migration",
      message:
        "The conversation database was not created by this version of Poppet. Move it aside to start a new store.",
    });
  }
});

export const StoreDatabaseLive = Layer.effectContext(
  Effect.gen(function* () {
    const config = yield* AppConfig;
    const directory = join(config.dataDirectory, "store");
    const path = join(directory, "poppet.sqlite");

    yield* Effect.tryPromise({
      try: () => ensurePrivateDirectory(directory),
      catch: storageFailure,
    });

    yield* acquireOwnerLock(join(directory, "owner.lock")).pipe(
      Effect.mapError((error) =>
        error.reason === "busy"
          ? new StoreError({
              reason: "busy",
              message:
                "Another Poppet process has the store open. Stop it, or run the command while the worker is running so it can serve the request.",
            })
          : storageFailure(error),
      ),
    );

    yield* Effect.tryPromise({
      try: async () => {
        for (const suffix of ["-journal", "-wal", "-shm"]) {
          const handle = await openProtectedFile(`${path}${suffix}`, constants.O_RDONLY, {
            makePrivate: true,
          }).catch((cause: unknown) => (isMissingFile(cause) ? null : Promise.reject(cause)));

          await handle?.close();
        }

        const handle = await openProtectedFile(path, constants.O_RDWR | constants.O_CREAT, {
          makePrivate: true,
        });

        await handle.close();
      },
      catch: storageFailure,
    });

    const client = yield* SqliteClient.make({
      filename: path,
      transformResultNames: Str.snakeToCamel,
      transformQueryNames: Str.camelToSnake,
    }).pipe(Effect.provide(Reactivity.layer), Effect.mapError(storageFailure));

    yield* Effect.all([client`PRAGMA foreign_keys = ON`, client`PRAGMA synchronous = FULL`]).pipe(
      Effect.mapError(storageFailure),
    );

    yield* checkOrigin.pipe(
      Effect.andThen(migrate(storeSchema)),
      Effect.provideService(SqlClient.SqlClient, client),
      Effect.mapError(storageFailure),
    );

    return Context.make(StoreDatabase, { path }).pipe(Context.add(SqlClient.SqlClient, client));
  }),
);
