import { createHash, randomUUID } from "node:crypto";

import { AgentError, ChatSettings, identifyAttachment } from "@poppet/agent";
import { migrate } from "@poppet/store";
import { Clock, Context, Effect, Layer } from "effect";
import { SqlClient } from "effect/sql";

import type { Caller } from "#src/caller";
import {
  Conflict,
  Gone,
  InvalidRequest,
  NotFound,
  RequestTooLarge,
  UnsupportedMediaType,
} from "#src/contract";
import { webSchema } from "#src/migrations";
import type { Upload } from "#src/protocol";

const uploadLifetime = 60 * 60 * 1000;

const ownerOf = (caller: Caller) => `${caller.adapter}:${caller.senderId}`;

interface SavedUpload {
  readonly id: string;
  readonly owner: string;
  readonly name: string;
  readonly sha256: string;
  readonly createdAt: number;
  readonly submissionId: string | null;
  readonly body: Uint8Array | null;
}

const uploadUsed = () =>
  new Conflict({
    code: "upload_used",
    message: "An upload was already sent with another message. Upload the file again.",
  });

export const requireUsable = (uploads: ReadonlyArray<SavedUpload>) =>
  Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;

    if (uploads.some((upload) => upload.submissionId !== null)) {
      return yield* uploadUsed();
    }

    if (uploads.some((upload) => upload.createdAt <= now - uploadLifetime || !upload.body)) {
      return yield* new Gone({
        code: "upload_expired",
        message: "An upload expired. Upload the file again.",
      });
    }
  });

const makeUploads = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const policy = yield* ChatSettings;

  yield* migrate(webSchema);

  // Runs that were running have saved their attachments or will not resume, so used bodies go.
  yield* sql`UPDATE api_uploads SET body = NULL WHERE submission_id IS NOT NULL`;

  const removeExpiredUploads = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    yield* sql`DELETE FROM api_uploads
      WHERE submission_id IS NULL AND created_at <= ${now - uploadLifetime}`;
  });

  yield* removeExpiredUploads;

  yield* removeExpiredUploads.pipe(
    Effect.catchCause(Effect.logError),
    Effect.delay("1 minute"),
    Effect.forever,
    Effect.forkScoped,
  );

  /** Saves one file for a later submission, after checking it as an attachment. */
  const save = (caller: Caller, name: string, body: Uint8Array) =>
    Effect.gen(function* () {
      yield* removeExpiredUploads;

      const identified = yield* Effect.try({
        try: () => identifyAttachment({ name, body }, policy),
        catch: (error) =>
          error instanceof AgentError && error.tooLarge
            ? new RequestTooLarge({ code: "request_too_large", message: error.message })
            : new UnsupportedMediaType({
                code: "unsupported_attachment",
                message: error instanceof AgentError ? error.message : "Unsupported file.",
              }),
      });

      const id = randomUUID();
      const createdAt = yield* Clock.currentTimeMillis;
      const sha256 = createHash("sha256").update(body).digest("hex");

      yield* sql`INSERT INTO api_uploads
        (id, owner, name, media_type, size, sha256, body, created_at)
        VALUES (${id}, ${ownerOf(caller)}, ${identified.name}, ${identified.mediaType},
          ${body.length}, ${sha256}, ${body}, ${createdAt})`;

      return {
        id,
        name: identified.name,
        mediaType: identified.mediaType,
        size: body.length,
        expiresAt: createdAt + uploadLifetime,
      } satisfies Upload;
    });

  // The caller's uploads for a submission, in the order given.
  const forSubmission = (caller: Caller, ids: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      if (ids.length > policy.attachmentsPerMessage || new Set(ids).size !== ids.length) {
        return yield* new InvalidRequest({
          code: "invalid_request",
          message: `Attach at most ${policy.attachmentsPerMessage} different files to one message.`,
        });
      }

      const rows =
        ids.length === 0
          ? []
          : yield* sql<SavedUpload>`SELECT id, owner, name, sha256, created_at, submission_id, body
              FROM api_uploads WHERE ${sql.in("id", ids)}`;

      const owner = ownerOf(caller);

      return yield* Effect.forEach(ids, (id) => {
        const row = rows.find((candidate) => candidate.id === id);

        // Another client's upload reads as missing, so its existence does not leak.
        return row && row.owner === owner
          ? Effect.succeed(row)
          : Effect.fail(new NotFound({ code: "not_found", message: "Upload not found." }));
      });
    });

  const claim = (submissionId: string, uploads: ReadonlyArray<SavedUpload>) =>
    Effect.gen(function* () {
      if (uploads.length === 0) {
        return;
      }

      const claimed = yield* sql<{ readonly id: string }>`UPDATE api_uploads
        SET submission_id = ${submissionId}
        WHERE ${sql.in(
          "id",
          uploads.map((upload) => upload.id),
        )} AND submission_id IS NULL
        RETURNING id`;

      if (claimed.length !== uploads.length) {
        return yield* uploadUsed();
      }
    });

  const dropBodies = (submissionId: string) =>
    sql`UPDATE api_uploads SET body = NULL WHERE submission_id = ${submissionId}`;

  return {
    save,
    maxBytes: Math.max(policy.imageBytes, policy.textFileBytes),
    forSubmission,
    claim,
    dropBodies,
  };
});

/** Files saved for a later submission. Unused files expire, and used ones keep only their record. */
export class Uploads extends Context.Service<Uploads, Effect.Success<typeof makeUploads>>()(
  "poppet/Uploads",
) {}

export const UploadsLive = Layer.effect(Uploads, makeUploads);
