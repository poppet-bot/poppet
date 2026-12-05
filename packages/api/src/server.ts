import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { readdir } from "node:fs/promises";
import { isIP } from "node:net";
import { join } from "node:path";

import { AppConfig } from "@poppet/config";
import {
  timeoutSeconds,
  defaultWebLimits,
  limit,
  readBounded,
  readBoundedText,
  readProtectedFile,
} from "@poppet/io";
import { Cause, Context, Data, Effect, Exit, Layer, Option, Schema } from "effect";
import { HttpRouter, HttpServer, HttpServerRequest } from "effect/http";
import { HttpApiBuilder, OpenApi } from "effect/http-api";

import { WebChatLive, WebChat, webCaller } from "#src/chat";
import type { Caller } from "#src/chat";
import { Api, failureStatusOf, Internal, isApiFailure, NotFound, ServedApi } from "#src/contract";
import type { ApiFailure } from "#src/contract";
import { Login, SessionId } from "#src/protocol";
import type { ErrorCode, Failure, StreamEvent } from "#src/protocol";
import { ApiTokens, ApiTokensLive } from "#src/tokens";

export const WebSettings = Schema.Struct({
  origin: Schema.String.check(
    Schema.makeFilter((value) => {
      try {
        const url = new URL(value);

        return (
          url.origin === value &&
          (url.protocol === "https:" ||
            (url.protocol === "http:" &&
              ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))
        );
      } catch {
        return false;
      }
    }),
  ),
  hostname: Schema.Literals(["127.0.0.1", "::1", "localhost"]),
  port: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65_535 })),
  trustProxy: Schema.optionalKey(Schema.Boolean),
  accessKeyHash: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
});

export type WebSettings = typeof WebSettings.Type;

const loopbackPeers = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

const securityHeaders = {
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "content-security-policy":
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
};

const internalMessage =
  "Poppet could not complete this request. Check the worker logs and conversation before retrying.";

class ListenerError extends Data.TaggedError("ListenerError")<{
  readonly status: number;
  readonly code: ErrorCode;
  readonly message: string;
}> {}

const failure = (status: number, code: ErrorCode, message: string) =>
  Response.json({ code, message } satisfies Failure, { status });

type Run = <A, E>(effect: Effect.Effect<A, E>) => Promise<A>;

const runWith = (services: Context.Context<never>): Run => {
  const run: Run = async (effect) => {
    const exit = await Effect.runPromiseExitWith(services)(effect);

    if (Exit.isSuccess(exit)) {
      return exit.value;
    }

    const error = Option.getOrNull(Cause.findErrorOption(exit.cause));

    throw isApiFailure(error)
      ? new ListenerError({
          status: failureStatusOf(error),
          code: error.code,
          message: error.message,
        })
      : new ListenerError({ status: 500, code: "internal", message: internalMessage });
  };

  return run;
};

// Reads a JSON body within the size and time limits, before any route decodes it.
const readBody = async (request: Request, limits: typeof defaultWebLimits) => {
  if (request.headers.get("content-type") !== "application/json") {
    throw new ListenerError({
      status: 415,
      code: "unsupported_media_type",
      message: "Expected application/json.",
    });
  }

  const deadline = AbortSignal.timeout(limits.requestSeconds * 1000);
  const signal = AbortSignal.any([request.signal, deadline]);

  return request.body === null
    ? ""
    : readBoundedText(
        request.body,
        limits.bodyBytes,
        () =>
          new ListenerError({
            status: 413,
            code: "request_too_large",
            message: "Request too large.",
          }),
        signal,
      ).catch((cause: unknown) => {
        if (deadline.aborted) {
          throw new ListenerError({
            status: 408,
            code: "request_timeout",
            message: "Request timed out.",
          });
        }

        throw cause;
      });
};

const decodeBody = <A>(text: string, schema: Schema.Codec<A, string | object>) => {
  const value = Schema.decodeUnknownOption(Schema.fromJsonString(schema), {
    onExcessProperty: "error",
  })(text);

  if (Option.isNone(value)) {
    throw new ListenerError({ status: 400, code: "invalid_request", message: "Invalid request." });
  }

  return value.value;
};

const isOwnFailure = <E>(error: E): error is Extract<E, ApiFailure> => isApiFailure(error);

// Keeps the failures a route declares and reports anything else as an internal error.
const contain = <A, E>(effect: Effect.Effect<A, E>) =>
  effect.pipe(
    Effect.mapError((error) =>
      isOwnFailure(error) ? error : new Internal({ code: "internal", message: internalMessage }),
    ),
  );

const ok = { ok: true } as const;

// The listener records who sent each forwarded request, keyed by the request object, so a client
// cannot claim another identity through headers.
const callerOf = (callers: WeakMap<object, Caller>) =>
  Effect.flatMap(HttpServerRequest.HttpServerRequest, (request) => {
    const caller = callers.get(request.source);

    return caller
      ? Effect.succeed(caller)
      : Effect.fail(new Internal({ code: "internal", message: internalMessage }));
  });

const chatRoutes = (chat: WebChat["Service"], callers: WeakMap<object, Caller>) =>
  HttpApiBuilder.group(ServedApi, "chat", (handlers) =>
    handlers
      .handle("sessions", () => contain(chat.sessions))
      .handle("sessionList", ({ query }) => contain(chat.sessionList(query.source ?? "chat")))
      .handle("submit", ({ payload }) =>
        callerOf(callers).pipe(Effect.flatMap((caller) => contain(chat.submit(payload, caller)))),
      )
      .handle("receipt", ({ params }) =>
        contain(chat.receipt(params.id)).pipe(
          Effect.flatMap((receipt) =>
            receipt
              ? Effect.succeed(receipt)
              : Effect.fail(new NotFound({ code: "not_found", message: "Submission not found." })),
          ),
        ),
      )
      .handle("approvals", () => contain(chat.inbox))
      .handle("decide", ({ params, payload }) =>
        callerOf(callers).pipe(
          Effect.flatMap((caller) => contain(chat.decide(params.id, payload.decision, caller))),
        ),
      )
      .handle("snapshot", ({ params }) => contain(chat.snapshot(params.id)))
      .handle("messages", ({ params, query }) => contain(chat.page(params.id, query)))
      .handle("summary", ({ params }) => contain(chat.summarize(params.id)))
      .handle("stop", ({ params }) => contain(chat.stop(params.id)).pipe(Effect.as(ok)))
      .handle("remove", ({ params }) => contain(chat.remove(params.id)).pipe(Effect.as(ok))),
  );

const fallbackFailures = new Map<number, readonly [number, ErrorCode, string]>([
  [400, [400, "invalid_request", "Invalid request."]],
  [404, [404, "not_found", "Not found."]],
  [405, [404, "not_found", "Not found."]],
  [413, [413, "request_too_large", "Request too large."]],
]);

// HttpApi answers routing and decoding failures with empty bodies. Give them the documented shape.
const describeFailure = (response: Response) => {
  if (response.status < 400 || response.headers.get("content-type")?.includes("json")) {
    return response;
  }

  const [status, code, message] = fallbackFailures.get(response.status) ?? [
    500,
    "internal",
    internalMessage,
  ];

  return failure(status, code, message);
};

export const openApiDocument = OpenApi.fromApi(Api);

type Encoding = "br" | "gzip";

export interface WebAsset {
  readonly type: string;
  readonly body: Uint8Array<ArrayBuffer>;
  readonly encoded: ReadonlyMap<Encoding, Uint8Array<ArrayBuffer>>;
  readonly immutable: boolean;
}

const encodings = [
  ["br", "br"],
  ["gzip", "gz"],
] as const;

/** Loads the built assets with the compressed copies the web build writes beside them. */
export const loadWebAssets = async (directory: string) => {
  const names = new Set(await readdir(directory));
  const files = new Map<string, WebAsset>();

  await Promise.all(
    [...names].map(async (name) => {
      if (/^[a-zA-Z0-9_.-]+$/.test(name) && !/\.(?:br|gz)$/.test(name)) {
        const file = Bun.file(join(directory, name));
        const encoded = new Map<Encoding, Uint8Array<ArrayBuffer>>();

        for (const [encoding, extension] of encodings) {
          if (names.has(`${name}.${extension}`)) {
            encoded.set(encoding, await Bun.file(join(directory, `${name}.${extension}`)).bytes());
          }
        }

        files.set(`/${name}`, {
          type: file.type,
          body: await file.bytes(),
          encoded,
          // Bun names bundled scripts and styles with a content hash, so a new build gets new URLs.
          immutable: /-[a-z0-9]{8}\.(?:js|css)$/.test(name),
        });
      }
    }),
  );

  return files;
};

const accepted = (header: string | null) =>
  new Set(
    (header ?? "").split(",").flatMap((part) => {
      const [name = "", ...parameters] = part.split(";").map((value) => value.trim());
      const quality = parameters.find((value) => value.startsWith("q="));

      return quality !== undefined && Number(quality.slice(2)) <= 0 ? [] : [name.toLowerCase()];
    }),
  );

const assetResponse = (asset: WebAsset, acceptEncoding: string | null) => {
  const allowed = accepted(acceptEncoding);

  const encoding = encodings
    .map(([name]) => name)
    .find((name) => asset.encoded.has(name) && allowed.has(name));

  const headers = new Headers({
    "content-type": asset.type,
    "cache-control": asset.immutable ? "public, max-age=31536000, immutable" : "no-store",
  });

  if (asset.encoded.size > 0) {
    headers.set("vary", "accept-encoding");
  }

  if (encoding === undefined) {
    return new Response(asset.body, { headers });
  }

  headers.set("content-encoding", encoding);

  return new Response(asset.encoded.get(encoding), { headers });
};

const connected = ": connected\n\n";

// Full-snapshot mode: each change resends the whole conversation.
const snapshotSource = async (chat: WebChat["Service"], id: string, run: Run) => {
  let marker = await run(chat.marker(id));
  let previous = JSON.stringify(await run(chat.snapshot(id)));
  let first = true;

  return async () => {
    if (first) {
      first = false;

      return `data: ${previous}\n\n`;
    }

    const latest = await run(chat.marker(id));
    const current = latest === marker ? previous : JSON.stringify(await run(chat.snapshot(id)));
    const frame = current === previous ? connected : `data: ${current}\n\n`;
    previous = current;
    marker = latest;

    return frame;
  };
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
  let marker = await run(chat.marker(id));
  const opened = await run(chat.advanceStream(id, lastEventId));
  let eventId = opened.eventId;
  let pending: string | null = changeFrames(opened);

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
    const next = await run(chat.advanceStream(id, eventId));
    eventId = next.eventId;

    return changeFrames(next);
  };
};

const throttled = () => failure(429, "rate_limited", "Too many sign-in attempts. Wait a minute.");

export const webHandler = (
  settings: WebSettings,
  chat: WebChat["Service"],
  tokens: ApiTokens["Service"],
  assets: ReadonlyMap<string, WebAsset>,
  overrides: Partial<typeof defaultWebLimits> = {},
  services: Context.Context<never> = Context.empty(),
) => {
  const limits = { ...defaultWebLimits, ...overrides };
  const run = runWith(services);
  const logins = new Map<string, number>();
  const attempts = new Map<string, { count: number; windowStarted: number }>();
  let globalAttempts = { count: 0, windowStarted: 0 };
  let streams = 0;
  const secure = settings.origin.startsWith("https:");
  const expectedHost = new URL(settings.origin).host.toLowerCase();
  const cookieName = secure ? "__Host-poppet" : "poppet";
  const callers = new WeakMap<object, Caller>();

  const api = HttpRouter.toWebHandler(
    HttpApiBuilder.layer(ServedApi).pipe(
      Layer.provide(chatRoutes(chat, callers)),
      Layer.provide(HttpServer.layerServices),
    ),
    { disableLogger: true },
  );

  const overLimit = (client: string, now: number) => {
    if (now - globalAttempts.windowStarted >= 60_000) {
      globalAttempts = { count: 0, windowStarted: now };
    }

    for (const [address, entry] of attempts) {
      if (now - entry.windowStarted >= 60_000) {
        attempts.delete(address);
      }
    }

    return (
      globalAttempts.count >= limits.totalAttempts ||
      (attempts.get(client)?.count ?? 0) >= limits.clientAttempts
    );
  };

  const recordAttempt = (client: string, now: number) => {
    globalAttempts.count++;
    const entry = attempts.get(client) ?? { count: 0, windowStarted: now };
    entry.count++;
    attempts.set(client, entry);
  };

  const cookie = (value: string, maxAge: number) =>
    `${cookieName}=${value}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}${secure ? "; Secure" : ""}`;

  const route = async (request: Request, client: string) => {
    const url = new URL(request.url);
    const host = request.headers.get("host");

    if (host === null || host.toLowerCase() !== expectedHost) {
      return failure(403, "forbidden", "Unexpected host.");
    }

    const bearer = /^Bearer (\S+)$/i.exec(request.headers.get("authorization") ?? "")?.[1];

    // Browsers send cookies on their own, so cookie requests must come from the configured origin.
    // A bearer token is sent only by a client that holds it, so these checks do not apply.
    if (bearer === undefined && request.headers.get("sec-fetch-site") === "cross-site") {
      return failure(403, "forbidden", "Cross-site requests are not allowed.");
    }

    if (
      bearer === undefined &&
      request.method !== "GET" &&
      request.headers.get("origin") !== settings.origin
    ) {
      return failure(403, "forbidden", "Unexpected origin.");
    }

    if (request.method === "GET" && url.pathname === "/api/v1/openapi.json") {
      return Response.json(openApiDocument);
    }

    if (request.method === "GET" && !url.pathname.startsWith("/api/")) {
      const asset = assets.get(
        url.pathname === "/" || /^\/chat\/[A-Za-z0-9_-]+$/.test(url.pathname)
          ? "/index.html"
          : url.pathname,
      );

      return asset
        ? assetResponse(asset, request.headers.get("accept-encoding"))
        : new Response("Not found", { status: 404 });
    }

    const now = Date.now();

    for (const [key, expiry] of logins) {
      if (expiry <= now) {
        logins.delete(key);
      }
    }

    const token = request.headers
      .get("cookie")
      ?.split(";")
      .map((part) => part.trim())
      .find((part) => part.startsWith(`${cookieName}=`))
      ?.slice(cookieName.length + 1);

    const authenticated = () => token !== undefined && (logins.get(token) ?? 0) > Date.now();

    if (request.method === "POST" && url.pathname === "/api/v1/login") {
      if (overLimit(client, now)) {
        return throttled();
      }

      recordAttempt(client, now);
      const input = decodeBody(await readBody(request, limits), Login);
      const digest = createHash("sha256").update(input.key).digest();

      if (!timingSafeEqual(digest, Buffer.from(settings.accessKeyHash, "hex"))) {
        return failure(401, "incorrect_access_key", "Incorrect access key.");
      }

      if (logins.size >= limits.sessions) {
        const oldest = logins.keys().next().value;

        if (oldest !== undefined) {
          logins.delete(oldest);
        }
      }

      const key = randomBytes(32).toString("hex");
      logins.set(key, now + limits.sessionSeconds * 1000);

      return Response.json(ok, { headers: { "set-cookie": cookie(key, limits.sessionSeconds) } });
    }

    let caller: Caller | null = authenticated() ? webCaller : null;

    if (bearer !== undefined) {
      if (overLimit(client, now)) {
        return throttled();
      }

      const name = await run(tokens.verify(bearer));

      if (name === null) {
        recordAttempt(client, now);

        return failure(401, "unauthorized", "Unknown or revoked API token.");
      }

      caller = { adapter: "api", senderId: name };
    }

    if (caller === null) {
      return failure(401, "unauthorized", "Sign in to Poppet.");
    }

    // An open event stream checks this again, so a revoked token or ended sign-in closes it.
    const stillAuthorized = async () =>
      bearer === undefined ? authenticated() : (await run(tokens.verify(bearer))) !== null;

    if (request.method === "POST" && url.pathname === "/api/v1/logout") {
      if (token) {
        logins.delete(token);
      }

      return Response.json(ok, { headers: { "set-cookie": cookie("", 0) } });
    }

    if (request.method === "POST" && url.pathname === "/api/v1/uploads") {
      const name = url.searchParams.get("name");

      if (!name || name.length > 255) {
        return failure(400, "invalid_request", "Name the file with ?name=<file name>.");
      }

      const deadline = AbortSignal.timeout(limits.uploadSeconds * 1000);

      const body =
        request.body === null
          ? new Uint8Array()
          : await readBounded(
              request.body,
              chat.uploadLimit,
              () =>
                new ListenerError({
                  status: 413,
                  code: "request_too_large",
                  message: "The file is too large to attach.",
                }),
              AbortSignal.any([request.signal, deadline]),
            ).catch((cause: unknown) => {
              if (deadline.aborted) {
                throw new ListenerError({
                  status: 408,
                  code: "request_timeout",
                  message: "The upload timed out.",
                });
              }

              throw cause;
            });

      return Response.json(await run(chat.upload(caller, name, body)), { status: 201 });
    }

    const id = /^\/api\/v1\/sessions\/([^/]+)\/events$/.exec(url.pathname)?.[1];

    if (request.method === "GET" && id !== undefined) {
      if (!Schema.is(SessionId)(id)) {
        return failure(400, "invalid_request", "Invalid request.");
      }

      if (streams >= limits.streams) {
        return failure(429, "rate_limited", "Too many open event streams.");
      }

      const mode = url.searchParams.get("mode") ?? "snapshots";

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
    }

    // Every other API route goes through HttpApi, after the listener has read the body within its
    // limits.
    const forwarded =
      request.body === null || request.headers.get("content-length") === "0"
        ? request
        : new Request(request.url, {
            method: request.method,
            headers: request.headers,
            body: await readBody(request, limits),
            signal: request.signal,
          });

    callers.set(forwarded, caller);

    return describeFailure(await api.handler(forwarded));
  };

  const handle = async (request: Request, peer = "local") => {
    const forwarded =
      settings.trustProxy && loopbackPeers.has(peer)
        ? request.headers.get("x-forwarded-for")?.split(",").at(-1)?.trim()
        : undefined;

    const client = forwarded && isIP(forwarded) ? forwarded : peer;
    let response: Response;

    try {
      response = await route(request, client);
    } catch (error) {
      response =
        error instanceof ListenerError
          ? failure(error.status, error.code, error.message)
          : failure(400, "invalid_request", "Invalid request.");
    }

    for (const [name, value] of Object.entries(securityHeaders)) {
      response.headers.set(name, value);
    }

    if (!response.headers.has("cache-control")) {
      response.headers.set("cache-control", "no-store");
    }

    return response;
  };

  return Object.assign(handle, { dispose: api.dispose });
};

class WebChatStartError extends Data.TaggedError("WebChatStartError")<{
  readonly message: string;
}> {}

export const serveWebChat = (assetDirectory: string) =>
  Effect.gen(function* () {
    const config = yield* AppConfig;

    const text = yield* Effect.tryPromise({
      try: () =>
        readProtectedFile(join(config.dataDirectory, "web.json"), {
          maxBytes: 4096,
          privateOnly: true,
        }),
      catch: () =>
        new WebChatStartError({
          message: "Cannot read web.json. Use an owner-only regular file with mode 600.",
        }),
    });

    if (text === null) {
      return;
    }

    const settings = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(WebSettings), {
      onExcessProperty: "error",
    })(text).pipe(
      Effect.mapError(
        () =>
          new WebChatStartError({
            message: "Invalid web.json. Set origin, hostname, port and accessKeyHash.",
          }),
      ),
    );

    const assets = yield* Effect.tryPromise({
      try: async () => {
        const files = await loadWebAssets(assetDirectory);

        if (!files.has("/index.html")) {
          throw new Error("Missing index.html");
        }

        return files;
      },
      catch: () =>
        new WebChatStartError({
          message: "Build the web app first with bun run --cwd apps/web build.",
        }),
    });

    const context = yield* Layer.build(Layer.mergeAll(WebChatLive, ApiTokensLive));
    const chat = Context.get(context, WebChat);
    const tokens = Context.get(context, ApiTokens);

    const limits = {
      sessions: yield* limit("webSessions"),
      sessionSeconds: yield* timeoutSeconds("webSessionSeconds"),
      requestSeconds: yield* timeoutSeconds("webRequestSeconds"),
      uploadSeconds: yield* timeoutSeconds("webUploadSeconds"),
      clientAttempts: yield* limit("webAuthClientAttempts"),
      totalAttempts: yield* limit("webAuthTotalAttempts"),
      bodyBytes: yield* limit("webChatBodyBytes"),
      streams: yield* limit("webChatStreams"),
    };

    const services = yield* Effect.context();

    const handler = yield* Effect.acquireRelease(
      Effect.sync(() => webHandler(settings, chat, tokens, assets, limits, services)),
      (handler) => Effect.promise(() => handler.dispose()),
    );

    yield* Effect.acquireRelease(
      Effect.try({
        try: () =>
          Bun.serve({
            hostname: settings.hostname,
            port: settings.port,
            maxRequestBodySize: Math.max(limits.bodyBytes, chat.uploadLimit),
            idleTimeout: limits.requestSeconds,
            fetch: async (request, server) => {
              const response = await handler(
                request,
                server.requestIP(request)?.address ?? "unknown",
              );

              if (response.headers.get("content-type") === "text/event-stream") {
                server.timeout(request, 0);
              }

              return response;
            },
          }),
        catch: () => new WebChatStartError({ message: "Could not start the web chat listener." }),
      }),
      (server) => Effect.promise(() => server.stop(true)),
    );
    yield* Effect.logInfo("web chat started").pipe(Effect.annotateLogs({ url: settings.origin }));
  });
