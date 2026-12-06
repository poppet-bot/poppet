import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

import { Effect, Schema } from "effect";

import type { HttpFetch } from "#src/oauth/http";
import type { WireStep } from "#src/test/fixtures/wire";

export const RecordedProtocol = Schema.Literals(["responses", "chat-completions"]);

export const RecordedStreamFixture = Schema.Struct({
  version: Schema.Literal(1),
  protocol: RecordedProtocol,
  model: Schema.NonEmptyString,
  status: Schema.Int,
  headers: Schema.Record(Schema.String, Schema.String),
  frames: Schema.Array(Schema.String),
});

export type RecordedProtocol = typeof RecordedProtocol.Type;

export type RecordedStreamFixture = typeof RecordedStreamFixture.Type;

const ALLOWED_HEADERS = new Set(["content-type", "cache-control"]);

const SENSITIVE_KEYS = new Set([
  "authorization",
  "cookie",
  "set-cookie",
  "api_key",
  "apikey",
  "access_token",
  "refresh_token",
  "id_token",
  "token",
  "secret",
  "password",
  "email",
  "account",
  "account_id",
  "organization",
  "org_id",
  "project_id",
  "user",
  "user_id",
]);

const SECRET_PATTERNS: ReadonlyArray<RegExp> = [
  /Bearer\s+[A-Za-z0-9._~+/=-]+/giu,
  /\bsk-[A-Za-z0-9_-]{8,}\b/gu,
  /\bgh[pousr]_[A-Za-z0-9]{10,}\b/gu,
  /\bxox[baprs]-[A-Za-z0-9-]{8,}\b/gu,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/gu,
  /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/gu,
];

const scrubSecrets = (value: string): string => {
  let result = value;

  for (const pattern of SECRET_PATTERNS) {
    result = result.replace(pattern, "[REDACTED]");
  }

  return result;
};

class PlaceholderTable {
  private readonly ids = new Map<string, string>();
  private readonly counts = new Map<string, number>();

  replace(prefix: string, original: string): string {
    const existing = this.ids.get(original);

    if (existing !== undefined) {
      return existing;
    }

    const next = (this.counts.get(prefix) ?? 0) + 1;
    this.counts.set(prefix, next);
    const placeholder = `${prefix}_fixture_${next}`;
    this.ids.set(original, placeholder);

    return placeholder;
  }
}

const idPrefix = (key: string, value: string): string => {
  if (key === "call_id" || value.startsWith("call_")) {
    return "call";
  }

  if (value.startsWith("resp_")) {
    return "resp";
  }

  if (value.startsWith("msg_")) {
    return "msg";
  }

  if (value.startsWith("rs_")) {
    return "rs";
  }

  if (value.startsWith("fc_")) {
    return "fc";
  }

  if (value.startsWith("chatcmpl")) {
    return "chatcmpl";
  }

  return "id";
};

const isString = Schema.is(Schema.String);
const isJsonArray = Schema.is(Schema.Array(Schema.Json));
const isJsonObject = Schema.is(Schema.JsonObject);

const sanitizeJsonValue = (
  value: Schema.Json,
  placeholders: PlaceholderTable,
  key = "",
): Schema.Json => {
  if (isString(value)) {
    if (key === "encrypted_content") {
      return placeholders.replace("encrypted", value);
    }

    if (key === "thoughtSignature" || key === "thought_signature") {
      return placeholders.replace("signature", value);
    }

    if (key === "call_id" || key === "id" || key === "item_id" || key === "response_id") {
      return placeholders.replace(idPrefix(key, value), value);
    }

    return scrubSecrets(value);
  }

  if (isJsonArray(value)) {
    return value.map((item) => sanitizeJsonValue(item, placeholders));
  }

  if (isJsonObject(value)) {
    const out: Record<string, Schema.Json> = {};

    for (const [entryKey, entryValue] of Object.entries(value)) {
      if (SENSITIVE_KEYS.has(entryKey.toLowerCase())) {
        continue;
      }

      out[entryKey] = sanitizeJsonValue(entryValue, placeholders, entryKey);
    }

    return out;
  }

  return value;
};

export const splitSseFrames = (raw: string): ReadonlyArray<string> =>
  raw
    .replaceAll("\r\n", "\n")
    .split("\n\n")
    .map((block) => block.trim())
    .filter((block) => block.length > 0)
    .map((block) => `${block}\n\n`);

export const sanitizeRecordedStream = (input: {
  readonly protocol: RecordedProtocol;
  readonly model: string;
  readonly status: number;
  readonly headers: Headers | Record<string, string>;
  readonly body: string;
}): RecordedStreamFixture => {
  const placeholders = new PlaceholderTable();
  const headers: Record<string, string> = {};

  const entries =
    input.headers instanceof Headers ? [...input.headers.entries()] : Object.entries(input.headers);

  for (const [name, value] of entries) {
    const lower = name.toLowerCase();

    if (ALLOWED_HEADERS.has(lower)) {
      headers[lower] = value;
    }
  }

  const frames = splitSseFrames(input.body).map((frame) => {
    const lines = frame.trimEnd().split("\n");
    const sanitizedLines: Array<string> = [];

    for (const line of lines) {
      if (line.startsWith("data:")) {
        const payload = line.slice(5).trim();

        if (payload === "[DONE]") {
          sanitizedLines.push("data: [DONE]");
          continue;
        }

        try {
          const parsed = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json))(payload);
          const clean = sanitizeJsonValue(parsed, placeholders);
          sanitizedLines.push(`data: ${JSON.stringify(clean)}`);
        } catch {
          sanitizedLines.push(`data: ${scrubSecrets(payload)}`);
        }
      } else if (line.startsWith("event:")) {
        sanitizedLines.push(line);
      }
    }

    return `${sanitizedLines.join("\n")}\n\n`;
  });

  return {
    version: 1,
    protocol: input.protocol,
    model: input.model,
    status: input.status,
    headers,
    frames,
  };
};

export const loadRecordedFixture = (path: string) =>
  Effect.tryPromise(() => readFile(path, "utf8")).pipe(
    Effect.flatMap((raw) =>
      Schema.decodeUnknownEffect(Schema.fromJsonString(RecordedStreamFixture), {
        onExcessProperty: "error",
      })(raw),
    ),
  );

export const replayFixtureStep = (fixture: RecordedStreamFixture): WireStep => ({
  type: "raw-sse",
  status: fixture.status,
  headers: fixture.headers,
  frames: fixture.frames,
});

export interface CaptureFixtureOptions {
  readonly protocol: RecordedProtocol;
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly model: string;
  readonly outputPath: string;
  readonly http?: HttpFetch;
}

export const captureStreamFixture = async (
  options: CaptureFixtureOptions,
): Promise<{ readonly fixture: RecordedStreamFixture; readonly summary: string }> => {
  const http: HttpFetch =
    options.http ?? ((input, init) => fetch(input, { ...init, redirect: "error" }));

  const endpoint =
    options.protocol === "responses"
      ? `${options.baseUrl.replace(/\/$/u, "")}/responses`
      : `${options.baseUrl.replace(/\/$/u, "")}/chat/completions`;

  const payload =
    options.protocol === "responses"
      ? {
          model: options.model,
          stream: true,
          store: false,
          instructions: "Use the lookup_status tool once for synthetic fixture capture.",
          input: [{ role: "user", content: "Check synthetic status for fixture capture." }],
          tools: [
            {
              type: "function",
              name: "lookup_status",
              description: "Return a synthetic status value.",
              parameters: {
                type: "object",
                properties: { target: { type: "string" } },
                required: ["target"],
                additionalProperties: false,
              },
            },
          ],
          tool_choice: "auto",
        }
      : {
          model: options.model,
          stream: true,
          stream_options: { include_usage: true },
          messages: [
            {
              role: "system",
              content: "Use the lookup_status tool once for synthetic fixture capture.",
            },
            { role: "user", content: "Check synthetic status for fixture capture." },
          ],
          tools: [
            {
              type: "function",
              function: {
                name: "lookup_status",
                description: "Return a synthetic status value.",
                parameters: {
                  type: "object",
                  properties: { target: { type: "string" } },
                  required: ["target"],
                  additionalProperties: false,
                },
              },
            },
          ],
          tool_choice: "auto",
        };

  const response = await http(endpoint, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${options.apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(payload),
  });

  const body = await response.text();

  const fixture = sanitizeRecordedStream({
    protocol: options.protocol,
    model: options.model,
    status: response.status,
    headers: response.headers,
    body,
  });

  await mkdir(dirname(options.outputPath), { recursive: true });
  await writeFile(options.outputPath, `${JSON.stringify(fixture, null, 2)}\n`, "utf8");

  return {
    fixture,
    summary: `Captured ${fixture.protocol} fixture (${fixture.status}, ${fixture.frames.length} frames) -> ${options.outputPath}`,
  };
};
