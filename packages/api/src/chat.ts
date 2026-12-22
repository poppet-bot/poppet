import { createHash } from "node:crypto";

import {
  Agent,
  ChatSettings,
  formatConversation,
  Skills,
  skillSummaries,
  summarizeRequest,
} from "@poppet/agent";
import type { AttachmentInput } from "@poppet/agent";
import { AppConfig } from "@poppet/config";
import { gatewaySchema } from "@poppet/gateway";
import { memorySchema } from "@poppet/memory";
import { Store, decodeRow, migrate } from "@poppet/store";
import { taskSchema } from "@poppet/tasks";
import { Clock, Cause, Context, Effect, Exit, Fiber, Layer, Semaphore, Stream } from "effect";
import { SqlClient } from "effect/sql";

import { webCaller } from "#src/caller";
import type { Caller } from "#src/caller";
import { chatStream } from "#src/chat-stream";
import { approvalCard, chatViews, ReceiptRow, toReceipt } from "#src/chat-views";
import type { LiveReply } from "#src/chat-views";
import { Conflict, NotFound, RateLimited } from "#src/contract";
import { ListApi, ListApiLive } from "#src/lists";
import { webSchema } from "#src/migrations";
import type {
  DecisionResult,
  SessionList,
  InboxApproval,
  ChatSession,
  Receipt,
  Submission,
} from "#src/protocol";
import { requireUsable, Uploads, UploadsLive } from "#src/uploads";

interface RunningReply extends LiveReply {
  fiber: Fiber.Fiber<void> | null;
}

const makeWebChat = Effect.gen(function* () {
  const store = yield* Store;
  const agent = yield* Agent;
  const config = yield* AppConfig;
  const uploads = yield* Uploads;
  const skills = yield* Skills;
  const { skillDescriptionBytes } = yield* ChatSettings;
  const sql = yield* SqlClient.SqlClient;
  const scope = yield* Effect.scope;
  const submissions = yield* Semaphore.make(1);
  const active = new Map<string, RunningReply>();

  yield* migrate(taskSchema);
  yield* migrate(gatewaySchema);
  yield* migrate(memorySchema);
  yield* migrate(webSchema);
  yield* sql`UPDATE web_chat_submissions SET
    status = COALESCE((SELECT status FROM runs WHERE runs.id = web_chat_submissions.id AND status IN ('completed', 'failed', 'interrupted')), 'interrupted'),
    error = CASE WHEN EXISTS (SELECT 1 FROM runs WHERE runs.id = web_chat_submissions.id AND status = 'completed') THEN NULL
      ELSE 'Worker restarted. Inspect the conversation before sending again.' END
    WHERE status = 'accepted' AND id NOT IN (
      SELECT a.run_id FROM approvals a JOIN tool_calls c USING(run_id, call_id)
      WHERE c.status = 'pending' AND a.state IN ('pending','approved','denied')
    )`;

  const views = chatViews(sql, store, active);

  const receipt = (id: string) =>
    sql`SELECT * FROM web_chat_submissions WHERE id = ${id}`.pipe(decodeRow(ReceiptRow));

  const marker = (id: string) =>
    Effect.gen(function* () {
      const [row] = yield* sql<{
        readonly updatedAt: number | null;
        readonly title: string | null;
        readonly titleSource: string | null;
        readonly lastMessage: number | null;
        readonly approvals: string | null;
        readonly statuses: string | null;
      }>`SELECT
        (SELECT updated_at FROM sessions WHERE id = ${id}) AS updatedAt,
        (SELECT title FROM sessions WHERE id = ${id}) AS title,
        (SELECT title_source FROM sessions WHERE id = ${id}) AS titleSource,
        (SELECT MAX(id) FROM messages WHERE session_id = ${id}) AS lastMessage,
        (SELECT group_concat(a.id || a.state) FROM approvals a JOIN web_chat_submissions w ON w.id=a.run_id WHERE w.session_id=${id}) AS approvals,
        (SELECT group_concat(status) FROM web_chat_submissions WHERE session_id = ${id}) AS statuses`;

      const running = active.get(id);

      return JSON.stringify([
        row?.updatedAt ?? null,
        row?.title ?? null,
        row?.titleSource ?? null,
        row?.lastMessage ?? null,
        row?.statuses ?? null,
        row?.approvals ?? null,
        running ? [running.id, running.text.length] : null,
      ]);
    });

  const start = (
    sessionId: string,
    id: string,
    text: string,
    resumed: boolean,
    attachments: ReadonlyArray<AttachmentInput> = [],
  ) =>
    Effect.gen(function* () {
      const previousMessageId = resumed
        ? ((yield* sql<{
            lastId: number;
          }>`SELECT MAX(id) AS last_id FROM messages WHERE run_id = ${id}`)[0]?.lastId ?? 0)
        : 0;

      const running: RunningReply = { id, input: text, previousMessageId, text: "", fiber: null };
      active.set(sessionId, running);

      let waiting = false;
      const options = { runId: id, approvalRequester: { surface: "web" } };

      const stream = resumed
        ? agent.resume(id, options)
        : agent.send(sessionId, text, {
            ...options,
            ...(attachments.length > 0 && { attachments }),
          });

      const execute = stream.pipe(
        Stream.runForEach((event) =>
          Effect.sync(() => {
            if (event.type === "waiting") {
              waiting = true;
            }

            if (event.type === "text-delta") {
              running.text += event.text;
            }
          }),
        ),
        Effect.onExit((exit) =>
          Effect.gen(function* () {
            // The run saved its attachments before it started, so the uploaded copies can go.
            yield* uploads.dropBodies(id);

            if (waiting) {
              return;
            }

            const status = Exit.isSuccess(exit)
              ? "completed"
              : Cause.hasInterrupts(exit.cause)
                ? "interrupted"
                : "failed";

            let error: string | null = null;

            if (status === "interrupted") {
              error = "Reply stopped. It will not restart automatically.";
            }

            if (status === "failed") {
              error = "The reply failed. Run poppet chat show for details.";
            }

            yield* sql`UPDATE web_chat_submissions SET status = ${status}, error = ${error} WHERE id = ${id}`;
          }).pipe(Effect.ensuring(Effect.sync(() => active.delete(sessionId)))),
        ),
        Effect.catchCause(() => Effect.void),
      );

      running.fiber = yield* execute.pipe(Effect.interruptible, Effect.forkIn(scope));
    });

  const reconcile = submissions.withPermit(
    Effect.gen(function* () {
      yield* store.expireApprovals;

      const rows = yield* sql<{
        id: string;
        sessionId: string;
        status: string;
      }>`SELECT w.id,w.session_id,r.status FROM web_chat_submissions w JOIN runs r ON w.id=r.id WHERE w.status='accepted' AND EXISTS (SELECT 1 FROM approvals a WHERE a.run_id=w.id AND a.state != 'pending')`;

      for (const row of rows) {
        if (active.has(row.sessionId)) {
          continue;
        }

        if (row.status === "running") {
          const latest = yield* store.latestApproval(row.id);

          if (active.size < 16 && (latest?.state === "approved" || latest?.state === "denied")) {
            yield* start(row.sessionId, row.id, "", true);
          }
        } else if (
          row.status === "failed" ||
          row.status === "interrupted" ||
          row.status === "completed"
        ) {
          yield* sql`UPDATE web_chat_submissions SET status=${row.status},error=${row.status === "completed" ? null : "Reply ended. See the approval for details."} WHERE id=${row.id}`;
        }
      }
    }),
  );

  yield* reconcile.pipe(
    Effect.catchCause(Effect.logError),
    Effect.delay("500 millis"),
    Effect.forever,
    Effect.forkScoped,
  );

  const inbox = Effect.gen(function* () {
    yield* store.expireApprovals;

    return yield* Effect.forEach(yield* store.pendingApprovals, (approval) =>
      Effect.gen(function* () {
        const source = formatConversation(approval.requester);
        const run = yield* store.run(approval.runId);
        const session = run && (yield* store.session(run.sessionId));

        return {
          card: yield* approvalCard(approval),
          action: summarizeRequest(approval),
          conversation: session ? `${source} · ${session.title || session.id}` : source,
          expiresAt: approval.expiresAt,
        } satisfies InboxApproval;
      }),
    );
  });

  const decide = (id: string, decision: "approved" | "denied", caller: Caller) =>
    Effect.gen(function* () {
      const approval = yield* store.approval(id);

      if (!approval) {
        return yield* new NotFound({ code: "not_found", message: "Approval not found." });
      }

      yield* store.decideApproval(id, {
        decision,
        adapter: caller.adapter,
        senderId: caller.senderId,
        at: yield* Clock.currentTimeMillis,
      });
      yield* store.expireApprovals;

      const state = (yield* store.approval(id))?.state;

      return (state === undefined ? {} : { state }) satisfies DecisionResult;
    });

  const submit = (input: Submission, caller: Caller = webCaller) =>
    Effect.gen(function* () {
      const files = yield* uploads.forSubmission(caller, input.attachments ?? []);

      // File hashes join the fingerprint, so a retry that uploads the same files again matches.
      const fingerprint = createHash("sha256")
        .update(
          JSON.stringify(
            files.length === 0
              ? [input.sessionId, input.text]
              : [input.sessionId, input.text, files.map((file) => file.sha256)],
          ),
        )
        .digest("hex");

      const existing = yield* receipt(input.id);

      if (existing) {
        if (existing.fingerprint !== fingerprint) {
          return yield* new Conflict({
            code: "submission_conflict",
            message: "This submission ID already belongs to another message.",
          });
        }

        return toReceipt(existing);
      }

      yield* requireUsable(files);

      if (input.sessionId && active.has(input.sessionId)) {
        return yield* new Conflict({
          code: "busy",
          message: "Wait for the current reply or stop it before sending.",
        });
      }

      if (active.size >= 16) {
        return yield* new RateLimited({
          code: "rate_limited",
          message: "Too many active conversations. Wait for a reply to finish.",
        });
      }

      const model = config.model;

      if (!input.sessionId && !model) {
        return yield* new Conflict({
          code: "model_not_set",
          message: "Set a model in Poppet's config.json first.",
        });
      }

      const accepted = yield* sql.withTransaction(
        Effect.gen(function* () {
          const session = input.sessionId
            ? yield* store.session(input.sessionId)
            : yield* store.createSession(config.provider, model ?? "");

          if (!session) {
            return yield* new NotFound({ code: "not_found", message: "Conversation not found." });
          }

          const runs = yield* store.runs(session.id);

          if (
            runs.some(
              (run) =>
                run.status === "pending" || run.status === "running" || run.status === "waiting",
            )
          ) {
            return yield* new Conflict({
              code: "busy",
              message: "This conversation already has a reply in progress.",
            });
          }

          yield* sql`INSERT INTO web_chat_submissions (id, session_id, fingerprint, status) VALUES (${input.id}, ${session.id}, ${fingerprint}, 'accepted')`;

          yield* uploads.claim(input.id, files);

          return {
            id: input.id,
            sessionId: session.id,
            status: "accepted",
            error: null,
          } satisfies Receipt;
        }),
      );

      yield* start(
        accepted.sessionId,
        input.id,
        input.text,
        false,
        files.map((file) => ({ name: file.name, body: file.body ?? new Uint8Array() })),
      );

      return accepted;
    }).pipe((effect) => submissions.withPermit(effect), Effect.uninterruptible);

  const stop = (id: string) =>
    submissions
      .withPermit(Effect.sync(() => active.get(id)?.fiber))
      .pipe(Effect.flatMap((fiber) => (fiber ? Fiber.interrupt(fiber) : Effect.void)));

  const remove = (id: string) =>
    Effect.gen(function* () {
      const busy = new Conflict({
        code: "busy",
        message: "Stop the current reply before deleting this conversation.",
      });

      if (!(yield* store.session(id))) {
        return yield* new NotFound({ code: "not_found", message: "Conversation not found." });
      }

      if (active.has(id)) {
        return yield* busy;
      }

      yield* store
        .deleteSessions([id])
        .pipe(Effect.mapError((error) => (error.reason === "conflict" ? busy : error)));
    }).pipe((effect) => submissions.withPermit(effect));

  const sessions = (source: string) =>
    sql<ChatSession>`SELECT id, title, provider, model, updated_at FROM sessions
      ${source === "all" ? sql`` : sql`WHERE origin = ${source}`}
      ORDER BY updated_at DESC, created_at, id`;

  const sessionList = (source: string) =>
    Effect.gen(function* () {
      const origins = yield* sql<{ readonly origin: string }>`SELECT DISTINCT origin FROM sessions
        WHERE origin GLOB 'gateway:*' ORDER BY origin`;

      return {
        sessions: yield* sessions(source),
        gateways: origins.map(({ origin }) => origin.slice("gateway:".length)),
      } satisfies SessionList;
    });

  return {
    advanceStream: chatStream(sql, store, views),
    decide,
    upload: uploads.save,
    uploadLimit: uploads.maxBytes,
    inbox,
    page: views.page,
    summarize: views.summarize,
    remove,
    lists: yield* ListApi,
    sessions: sessions("all"),
    sessionList,
    skills: skillSummaries(skills, skillDescriptionBytes),
    snapshot: views.snapshot,
    marker,
    submit,
    stop,
    receipt: (id: string) =>
      receipt(id).pipe(Effect.map((value) => (value ? toReceipt(value) : null))),
  };
});

export class WebChat extends Context.Service<WebChat, Effect.Success<typeof makeWebChat>>()(
  "poppet/WebChat",
) {}

export const WebChatLive = Layer.effect(WebChat, makeWebChat).pipe(
  Layer.provide([ListApiLive, UploadsLive]),
);
