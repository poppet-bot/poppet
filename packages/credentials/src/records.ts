import { join } from "node:path";

import {
  ensurePrivateDirectory,
  readProtectedFile,
  unlinkIfPresent,
  writeFileAtomic,
} from "@poppet/io";
import { Data, Effect, Schema } from "effect";

import { protectedJsonStore } from "#src/json-store";
import { acquireOwnerLock } from "#src/lock";

export class RecordStoreError extends Data.TaggedError("RecordStoreError")<{
  readonly message: string;
}> {}

export const protectedFiles = <E, Name extends string = string>(
  directory: string,
  failure: (name: Name) => E,
  maxBytes = Infinity,
) => {
  const path = (name: Name) => join(directory, `${name}.json`);

  const attempt = <A>(name: Name, run: () => Promise<A>) =>
    Effect.tryPromise({ try: run, catch: () => failure(name) });

  return {
    read: (name: Name) =>
      attempt(name, async () =>
        (await ensurePrivateDirectory(directory, { create: false, strict: true }))
          ? readProtectedFile(path(name), { maxBytes, privateOnly: true })
          : null,
      ),
    lock: (name: Name) =>
      attempt(name, () => ensurePrivateDirectory(directory)).pipe(
        Effect.andThen(acquireOwnerLock(join(directory, `${name}.lock`))),
      ),
    write: (name: Name, contents: string | null) =>
      attempt(name, () =>
        contents === null ? unlinkIfPresent(path(name)) : writeFileAtomic(path(name), contents),
      ),
  };
};

const failure = (name: string) =>
  new RecordStoreError({ message: `Cannot read or write Poppet's protected ${name} record.` });

const RecordName = Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]{0,79}$/));

export const makeRecordStore = (dataDirectory: string) => {
  const store = protectedJsonStore({
    directory: join(dataDirectory, "auth"),
    maxBytes: 65_536,
    nameSchema: RecordName,
    valueSchema: Schema.Struct({ version: Schema.Literal(1), name: RecordName, data: Schema.Json }),
    ownerOf: (saved) => saved.name,
    failure,
    lockRetry: { delay: "50 millis", times: 100 },
  });

  return {
    read: (name: string) =>
      store.read(name).pipe(Effect.map((saved) => (saved === null ? null : saved.data))),
    update: <E, R>(
      name: string,
      change: (current: Schema.Json | null) => Effect.Effect<Schema.Json | null, E, R>,
    ) =>
      store
        .update(name, (current) =>
          change(current === null ? null : current.data).pipe(
            Effect.map((next) =>
              next === null ? null : { version: 1 as const, name, data: next },
            ),
          ),
        )
        .pipe(Effect.map((saved) => (saved === null ? null : saved.data))),
  };
};
