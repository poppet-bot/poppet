// A dependency-free client for the Poppet HTTP API. It imports only types, so browser bundles do
// not include Effect. Effect programs can derive a client from `@poppet/api/contract` instead.
import type {
  ListBoard,
  ListUpdate,
  ChatSession,
  ChatSnapshot,
  Decision,
  DecisionResult,
  ErrorCode,
  InboxApproval,
  MessagePage,
  MessagePageQuery,
  Receipt,
  SessionList,
  SessionSummary,
  SkillSummary,
  Upload,
  Submission,
} from "#src/protocol";

export class ApiError extends Error {
  constructor(
    readonly status: number,
    /** A stable `ErrorCode`. Unknown codes may appear in later versions. */
    readonly code: ErrorCode | (string & {}) | null,
    message: string,
  ) {
    super(message);
  }
}

export interface ClientOptions {
  /** The API origin, such as `https://poppet.example`. Defaults to the current origin. */
  readonly baseUrl?: string;
  /** Defaults to `same-origin`, which sends the sign-in cookie to the current origin. */
  readonly credentials?: "include" | "omit" | "same-origin";
  /** An API token from `poppet api token create`, sent as a bearer token. */
  readonly token?: string;
  /** Defaults to the global `fetch` at the time of each request. */
  readonly fetch?: (input: string, init: RequestInit) => Promise<Response>;
}

interface Ok {
  readonly ok: true;
}

const isErrorBody = (
  body: unknown,
): body is { readonly code?: unknown; readonly message?: unknown } =>
  body !== null && typeof body === "object" && !Array.isArray(body);

const isString = (value: unknown): value is string => typeof value === "string";

const pageQuery = (query: MessagePageQuery) => {
  const params = new URLSearchParams();

  if (query.before !== undefined) {
    params.set("before", String(query.before));
  }

  if (query.limit !== undefined) {
    params.set("limit", String(query.limit));
  }

  return params.size === 0 ? "" : `?${params}`;
};

export const createClient = (options: ClientOptions = {}) => {
  const baseUrl = options.baseUrl ?? "";
  const credentials = options.credentials ?? "same-origin";

  const request = async <T>(
    path: string,
    init: {
      readonly method?: string;
      readonly body?: object;
      readonly file?: Blob | Uint8Array<ArrayBuffer>;
    } = {},
  ): Promise<T> => {
    const send = options.fetch ?? globalThis.fetch;
    const sent = init.body !== undefined || init.file !== undefined;
    const method = init.method ?? (sent ? "POST" : "GET");

    const headers = {
      ...(options.token !== undefined && { authorization: `Bearer ${options.token}` }),
      ...(init.body !== undefined && { "content-type": "application/json" }),
      ...(init.file !== undefined && { "content-type": "application/octet-stream" }),
    };

    const response = await send(`${baseUrl}${path}`, {
      method,
      credentials,
      headers,
      ...(init.body !== undefined && { body: JSON.stringify(init.body) }),
      ...(init.file !== undefined && { body: init.file }),
    });

    if (!response.ok) {
      const body: unknown = await response.json().catch(() => null);
      const failure = isErrorBody(body) ? body : {};

      throw new ApiError(
        response.status,
        isString(failure.code) ? failure.code : null,
        isString(failure.message) ? failure.message : `Request failed (HTTP ${response.status}).`,
      );
    }

    // SAFETY: The server encodes each response with the route's schema, which T names.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    return (await response.json()) as T;
  };

  const id = encodeURIComponent;

  return {
    lists: () => request<ListBoard>("/api/v1/lists"),
    updateLists: (body: ListUpdate) => request<ListBoard>("/api/v1/lists", { body }),
    login: (key: string) => request<Ok>("/api/v1/login", { body: { key } }),
    logout: () => request<Ok>("/api/v1/logout", { body: {} }),
    sessions: () => request<ReadonlyArray<ChatSession>>("/api/v1/sessions"),
    sessionList: (source: string) =>
      request<SessionList>(`/api/v1/session-list?source=${id(source)}`),
    /** The skills a message can name as `$name`. */
    skills: () => request<ReadonlyArray<SkillSummary>>("/api/v1/skills"),
    submit: (submission: Submission) =>
      request<Receipt>("/api/v1/submissions", { body: submission }),
    receipt: (submissionId: string) => request<Receipt>(`/api/v1/submissions/${id(submissionId)}`),
    approvals: () => request<ReadonlyArray<InboxApproval>>("/api/v1/approvals"),
    decide: (approvalId: string, decision: Decision["decision"]) =>
      request<DecisionResult>(`/api/v1/approvals/${id(approvalId)}`, {
        body: { decision } satisfies Decision,
      }),
    snapshot: (sessionId: string) => request<ChatSnapshot>(`/api/v1/sessions/${id(sessionId)}`),
    /** One page of messages, newest first. Pass `nextBefore` back as `before` for older ones. */
    messages: (sessionId: string, query: MessagePageQuery = {}) =>
      request<MessagePage>(`/api/v1/sessions/${id(sessionId)}/messages${pageQuery(query)}`),
    /** Uploads one file to attach to a later `submit`. Unused uploads expire after an hour. */
    upload: (name: string, file: Blob | Uint8Array<ArrayBuffer>) =>
      request<Upload>(`/api/v1/uploads?name=${id(name)}`, { file }),
    summary: (sessionId: string) =>
      request<SessionSummary>(`/api/v1/sessions/${id(sessionId)}/summary`),
    stop: (sessionId: string) =>
      request<Ok>(`/api/v1/sessions/${id(sessionId)}/stop`, { body: {} }),
    remove: (sessionId: string) =>
      request<Ok>(`/api/v1/sessions/${id(sessionId)}`, { method: "DELETE" }),
    /** The URL of a conversation's server-sent snapshots, for `EventSource`. */
    eventsUrl: (sessionId: string) => `${baseUrl}/api/v1/sessions/${id(sessionId)}/events`,
  };
};

export type Client = ReturnType<typeof createClient>;
