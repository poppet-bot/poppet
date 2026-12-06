import type { ScriptedResponseTurn } from "@poppet/provider-fake";
import { Deferred, Effect, Exit, Schema } from "effect";

export interface RecordedWireRequest {
  readonly method: string;
  readonly pathname: string;
  readonly headers: Record<string, string>;
  readonly body: Schema.Json;
}

export type WireStep =
  | { readonly type: "turn"; readonly turn: ScriptedResponseTurn }
  | {
      readonly type: "raw-sse";
      readonly status?: number;
      readonly headers?: Record<string, string>;
      readonly frames: ReadonlyArray<string>;
    }
  | {
      readonly type: "http-error";
      readonly status: number;
      readonly headers?: Record<string, string>;
      readonly body?: string | Schema.JsonObject;
    }
  | {
      readonly type: "stall";
      readonly initialFrames: ReadonlyArray<string>;
      readonly onFlushed: Deferred.Deferred<void>;
      readonly onCancelled: Deferred.Deferred<void>;
    };

const wireToolName = (name: string, namespace: string | null | undefined) =>
  namespace ? `${namespace}__${name}` : name;

const encodeResponsesTurn = (turn: ScriptedResponseTurn): ReadonlyArray<string> => {
  const frames: Array<string> = [];
  const output: Array<Schema.JsonObject> = [];

  for (const delta of turn.reasoningDeltas ?? []) {
    frames.push(
      `event: response.reasoning_summary_text.delta\ndata: ${JSON.stringify({
        type: "response.reasoning_summary_text.delta",
        item_id: "rs_wire_1",
        summary_index: 0,
        delta,
      })}\n\n`,
    );
  }

  const textDeltas =
    turn.textDeltas !== undefined
      ? turn.textDeltas
      : turn.text !== undefined && turn.text.length > 0
        ? [turn.text]
        : [];

  for (const delta of textDeltas) {
    frames.push(
      `event: response.output_text.delta\ndata: ${JSON.stringify({
        type: "response.output_text.delta",
        delta,
      })}\n\n`,
    );
  }

  const combinedText = turn.text ?? (turn.textDeltas ? turn.textDeltas.join("") : undefined);

  if (combinedText !== undefined) {
    output.push({
      type: "message",
      id: "msg_wire_1",
      role: "assistant",
      status: "completed",
      content: [{ type: "output_text", text: combinedText, annotations: [] }],
    });
  }

  for (const call of turn.toolCalls ?? []) {
    const base = {
      type: "function_call",
      id: `fc_${call.callId}`,
      call_id: call.callId,
      name: call.name,
      arguments: call.arguments,
      status: "completed",
    };

    output.push(call.namespace ? { ...base, namespace: call.namespace } : base);
  }

  for (const [output_index, item] of output.entries()) {
    frames.push(
      `event: response.output_item.done\ndata: ${JSON.stringify({
        type: "response.output_item.done",
        output_index,
        item,
      })}\n\n`,
    );
  }

  frames.push(
    `event: response.completed\ndata: ${JSON.stringify({
      type: "response.completed",
      response: {
        id: "resp_wire_1",
        status: "completed",
        output,
        usage: turn.usage
          ? { input_tokens: turn.usage.inputTokens, output_tokens: turn.usage.outputTokens }
          : null,
        error: null,
      },
    })}\n\n`,
    "data: [DONE]\n\n",
  );

  return frames;
};

const encodeChatCompletionsTurn = (turn: ScriptedResponseTurn): ReadonlyArray<string> => {
  const frames: Array<string> = [];

  const textDeltas =
    turn.textDeltas !== undefined
      ? turn.textDeltas
      : turn.text !== undefined && turn.text.length > 0
        ? [turn.text]
        : [];

  for (const [index, content] of textDeltas.entries()) {
    frames.push(
      `data: ${JSON.stringify({
        id: "chatcmpl_wire_1",
        object: "chat.completion.chunk",
        choices: [
          {
            index: 0,
            delta: index === 0 ? { role: "assistant", content } : { content },
            finish_reason: null,
          },
        ],
      })}\n\n`,
    );
  }

  for (const [index, call] of (turn.toolCalls ?? []).entries()) {
    const toolCalls = [
      {
        index,
        id: call.callId,
        type: "function",
        function: {
          name: wireToolName(call.name, call.namespace),
          arguments: call.arguments,
        },
      },
    ];

    const delta =
      index === 0 && textDeltas.length === 0
        ? { role: "assistant", tool_calls: toolCalls }
        : { tool_calls: toolCalls };

    frames.push(
      `data: ${JSON.stringify({
        id: "chatcmpl_wire_1",
        object: "chat.completion.chunk",
        choices: [
          {
            index: 0,
            delta,
            finish_reason: null,
          },
        ],
      })}\n\n`,
    );
  }

  const finishReason =
    turn.finishReason === "tool-calls" || (turn.toolCalls?.length ?? 0) > 0 ? "tool_calls" : "stop";

  const baseChunk = {
    id: "chatcmpl_wire_1",
    object: "chat.completion.chunk",
    choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
  };

  const finalChunk = turn.usage
    ? {
        ...baseChunk,
        usage: {
          prompt_tokens: turn.usage.inputTokens,
          completion_tokens: turn.usage.outputTokens,
        },
      }
    : baseChunk;

  frames.push(`data: ${JSON.stringify(finalChunk)}\n\n`, "data: [DONE]\n\n");

  return frames;
};

export interface WireServer {
  readonly url: string;
  readonly requests: ReadonlyArray<RecordedWireRequest>;
  readonly enqueue: (...steps: ReadonlyArray<WireStep>) => void;
  readonly close: () => Promise<void>;
}

export const startWireServer = (
  options: {
    readonly steps?: ReadonlyArray<WireStep>;
    readonly extraHandler?: (request: Request, origin: string) => Promise<Response | null>;
  } = {},
): WireServer => {
  const queue: Array<WireStep> = [...(options.steps ?? [])];
  const requests: Array<RecordedWireRequest> = [];
  const openControllers = new Set<ReadableStreamDefaultController<Uint8Array>>();
  const encoder = new TextEncoder();

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (request, listener) => {
      const origin = `http://127.0.0.1:${listener.port}`;

      if (options.extraHandler) {
        const handled = await options.extraHandler(request, origin);

        if (handled !== null) {
          return handled;
        }
      }

      const url = new URL(request.url);
      const rawBody = request.method === "POST" ? await request.text() : "";
      let parsedBody: Schema.Json = rawBody;

      if (rawBody.length > 0) {
        try {
          parsedBody = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json))(rawBody);
        } catch {
          parsedBody = rawBody;
        }
      }

      requests.push({
        method: request.method,
        pathname: url.pathname,
        headers: Object.fromEntries(request.headers.entries()),
        body: parsedBody,
      });

      if (url.pathname === "/v1/models") {
        return Response.json({
          models: [{ slug: "test-model", display_name: "Test model", visibility: "list" }],
        });
      }

      const step = queue.shift();

      if (step === undefined) {
        return Response.json(
          { error: { message: `No wire step queued for ${url.pathname}.` } },
          { status: 500 },
        );
      }

      if (step.type === "http-error") {
        const headers = new Headers(step.headers);

        if (step.body !== undefined && !Schema.is(Schema.String)(step.body)) {
          headers.set("Content-Type", "application/json");

          return new Response(JSON.stringify(step.body), { status: step.status, headers });
        }

        return new Response(step.body ?? "", { status: step.status, headers });
      }

      if (step.type === "raw-sse") {
        const headers = new Headers({
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          ...step.headers,
        });

        return new Response(step.frames.join(""), { status: step.status ?? 200, headers });
      }

      if (step.type === "stall") {
        let controllerRef: ReadableStreamDefaultController<Uint8Array> | null = null;

        const notifyCancelled = () => {
          if (controllerRef !== null) {
            openControllers.delete(controllerRef);
          }

          Deferred.doneUnsafe(step.onCancelled, Exit.void);
        };

        request.signal.addEventListener("abort", notifyCancelled, { once: true });

        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controllerRef = controller;
            openControllers.add(controller);

            for (const frame of step.initialFrames) {
              controller.enqueue(encoder.encode(frame));
            }

            Deferred.doneUnsafe(step.onFlushed, Exit.void);
          },
          cancel() {
            notifyCancelled();
          },
        });

        return new Response(stream, {
          status: 200,
          headers: {
            "Content-Type": "text/event-stream",
            "Cache-Control": "no-cache",
          },
        });
      }

      const frames =
        url.pathname === "/v1/chat/completions"
          ? encodeChatCompletionsTurn(step.turn)
          : encodeResponsesTurn(step.turn);

      return new Response(frames.join(""), {
        status: 200,
        headers: {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
        },
      });
    },
  });

  const close = async () => {
    for (const controller of openControllers) {
      try {
        controller.close();
      } catch {
        // Stream may already be closed or errored.
      }
    }

    openControllers.clear();
    await server.stop(true);
  };

  return {
    url: server.url.origin,
    requests,
    enqueue: (...steps) => {
      queue.push(...steps);
    },
    close,
  };
};

export const scopedWireServer = (options: Parameters<typeof startWireServer>[0] = {}) =>
  Effect.acquireRelease(
    Effect.sync(() => startWireServer(options)),
    (server) => Effect.promise(() => server.close()),
  );
