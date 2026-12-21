import { Schema } from "effect";

import type { WebChat } from "#src/chat";
import { SessionId } from "#src/protocol";
import type { StreamEvent } from "#src/protocol";
import { failure } from "#src/web-request";
import type { Run } from "#src/web-request";

const connected = ": connected\n\n";

const markedEventSource = async (
  chat: WebChat["Service"],
  id: string,
  run: Run,
  initial: string,
  onChange: () => Promise<string>,
) => {
  let marker = await run(chat.marker(id));
  let pending: string | null = initial;

  return async () => {
    if (pending !== null) {
      const frame = pending;
      pending = null;

      return frame;
    }

    const latest = await run(chat.marker(id));

    if (latest === marker) {
      return connected;
    }

    marker = latest;

    return onChange();
  };
};

// Full-snapshot mode: each change resends the whole conversation.
const snapshotSource = async (chat: WebChat["Service"], id: string, run: Run) => {
  let previous = JSON.stringify(await run(chat.snapshot(id)));

  return markedEventSource(chat, id, run, `data: ${previous}\n\n`, async () => {
    const current = JSON.stringify(await run(chat.snapshot(id)));
    const frame = current === previous ? connected : `data: ${current}\n\n`;
    previous = current;

    return frame;
  });
};

// Each batch of changes shares one event ID, sent on its last event. A client that resumes
// from an earlier ID receives the whole batch again and applies it again without effect.
const changeFrames = (batch: {
  readonly events: ReadonlyArray<StreamEvent>;
  readonly eventId: string;
}) =>
  batch.events.length === 0
    ? connected
    : batch.events
        .map(
          (event, index) =>
            `event: ${event.type}\n${index === batch.events.length - 1 ? `id: ${batch.eventId}\n` : ""}data: ${JSON.stringify(event)}\n\n`,
        )
        .join("");

// Changes mode: a snapshot, or the changes since `Last-Event-ID`, then typed changes.
const changesSource = async (
  chat: WebChat["Service"],
  id: string,
  lastEventId: string | null,
  run: Run,
) => {
  const opened = await run(chat.advanceStream(id, lastEventId));
  let eventId = opened.eventId;

  return markedEventSource(chat, id, run, changeFrames(opened), async () => {
    const next = await run(chat.advanceStream(id, eventId));
    eventId = next.eventId;

    return changeFrames(next);
  });
};

/** Opens event streams, at most `limit` at a time. Each poll checks `stillAuthorized` again. */
export const eventStreams = (chat: WebChat["Service"], run: Run, limit: number) => {
  let streams = 0;

  return async (request: Request, id: string, stillAuthorized: () => Promise<boolean>) => {
    if (!Schema.is(SessionId)(id)) {
      return failure(400, "invalid_request", "Invalid request.");
    }

    if (streams >= limit) {
      return failure(429, "rate_limited", "Too many open event streams.");
    }

    const mode = new URL(request.url).searchParams.get("mode") ?? "snapshots";

    if (mode !== "snapshots" && mode !== "changes") {
      return failure(400, "invalid_request", "Invalid request.");
    }

    streams++;
    let poll: () => Promise<string>;

    try {
      poll =
        mode === "changes"
          ? await changesSource(chat, id, request.headers.get("last-event-id"), run)
          : await snapshotSource(chat, id, run);
    } catch (cause) {
      streams--;
      throw cause;
    }

    let first = true;
    let closed = false;
    let cancelled = false;
    const encoder = new TextEncoder();

    const release = () => {
      if (closed) {
        return;
      }

      closed = true;
      streams--;
      request.signal.removeEventListener("abort", release);
    };

    if (request.signal.aborted) {
      release();
    } else {
      request.signal.addEventListener("abort", release, { once: true });
    }

    const stream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        const end = () => {
          release();

          if (!cancelled) {
            controller.close();
          }
        };

        if (!first) {
          await new Promise((resolve) => {
            setTimeout(resolve, 500);
          });
        }

        if (closed) {
          end();

          return;
        }

        try {
          if (!(await stillAuthorized())) {
            end();

            return;
          }

          const frame = await poll();

          if (closed) {
            end();

            return;
          }

          controller.enqueue(encoder.encode(frame));
          first = false;
        } catch {
          end();
        }
      },
      cancel: () => {
        cancelled = true;
        release();
      },
    });

    return new Response(stream, {
      headers: { "content-type": "text/event-stream", "x-accel-buffering": "no" },
    });
  };
};
