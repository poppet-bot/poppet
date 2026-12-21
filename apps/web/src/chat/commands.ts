import { Receipt, SessionList, Submission } from "@poppet/api/protocol";
import { Effect, Layer, Option, Schema } from "effect";
import { Command } from "effect/ui";

import {
  Confirm,
  PendingStorage,
  PendingStorageError,
  RequestIdGenerator,
} from "#src/services/browser";
import { ChatApi, WebApiError } from "#src/services/chat-api";

export class LoadPending extends Command.Service<LoadPending>()("chat/LoadPending", {
  success: Schema.NullOr(Submission),
  error: PendingStorageError,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const storage = yield* PendingStorage;

      return () => storage.load().pipe(Effect.map(Option.getOrNull));
    }),
  );
}

export class SavePending extends Command.Service<SavePending>()("chat/SavePending", {
  args: { submission: Submission },
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const storage = yield* PendingStorage;

      return ({ submission }) => storage.save(submission);
    }),
  );
}

export class ClearPending extends Command.Service<ClearPending>()("chat/ClearPending") {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const storage = yield* PendingStorage;

      return () => storage.clear();
    }),
  );
}

export class PrepareSubmission extends Command.Service<PrepareSubmission>()(
  "chat/PrepareSubmission",
  {
    args: {
      sessionId: Schema.NullOr(Schema.String),
      text: Schema.String,
    },
    success: Submission,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const ids = yield* RequestIdGenerator;
      const storage = yield* PendingStorage;

      return ({ sessionId, text }) =>
        Effect.gen(function* () {
          const submission: Submission = { id: yield* ids.next(), sessionId, text };
          yield* storage.save(submission);

          return submission;
        });
    }),
  );
}

export class RefreshSessions extends Command.Service<RefreshSessions>()("chat/RefreshSessions", {
  args: { source: Schema.String },
  success: SessionList,
  error: WebApiError,
  mode: "switch",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ChatApi;

      return ({ source }) => api.sessionList(source);
    }),
  );
}

export class SignOut extends Command.Service<SignOut>()("chat/SignOut", {
  success: Schema.Void,
  error: WebApiError,
  mode: "switch",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ChatApi;
      const storage = yield* PendingStorage;

      return () =>
        api.logout().pipe(
          Effect.catchIf(
            (error) => error.status === 401,
            () => Effect.void,
          ),
          Effect.tap(() => storage.clear()),
        );
    }),
  );
}

export class SubmitSubmission extends Command.Service<SubmitSubmission>()("chat/SubmitSubmission", {
  args: { submission: Submission },
  success: Receipt,
  error: WebApiError,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ChatApi;

      return ({ submission }) => api.submit(submission);
    }),
  );
}

export class CheckReceipt extends Command.Service<CheckReceipt>()("chat/CheckReceipt", {
  args: { submissionId: Schema.String },
  success: Receipt,
  error: WebApiError,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ChatApi;

      return ({ submissionId }) => api.receipt(submissionId);
    }),
  );
}

export class StopReply extends Command.Service<StopReply>()("chat/StopReply", {
  args: { sessionId: Schema.String },
  success: Schema.Void,
  error: WebApiError,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ChatApi;

      return ({ sessionId }) => api.stop(sessionId);
    }),
  );
}

export class AskConfirmDelete extends Command.Service<AskConfirmDelete>()("chat/AskConfirmDelete", {
  args: { title: Schema.String },
  success: Schema.Boolean,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const confirm = yield* Confirm;

      return ({ title }) => confirm.ask(`Delete ${JSON.stringify(title)}? This cannot be undone.`);
    }),
  );
}

export class RemoveSession extends Command.Service<RemoveSession>()("chat/RemoveSession", {
  args: { sessionId: Schema.String },
  success: Schema.Void,
  error: WebApiError,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ChatApi;

      return ({ sessionId }) => api.remove(sessionId);
    }),
  );
}

export const WorkspaceCommandsLayer = Layer.mergeAll(
  LoadPending.layer,
  SavePending.layer,
  ClearPending.layer,
  PrepareSubmission.layer,
  RefreshSessions.layer,
  SignOut.layer,
  SubmitSubmission.layer,
  CheckReceipt.layer,
  StopReply.layer,
  AskConfirmDelete.layer,
  RemoveSession.layer,
);
