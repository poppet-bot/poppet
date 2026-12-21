import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

import type { defaultWebLimits } from "@poppet/io";

import { webCaller } from "#src/caller";
import type { Caller } from "#src/caller";
import { Login } from "#src/protocol";
import type { ApiTokens } from "#src/tokens";
import { decodeBody, failure, readBody } from "#src/web-request";
import type { Run } from "#src/web-request";

interface Session {
  readonly token: string | undefined;
  readonly active: () => boolean;
}

interface Access {
  readonly caller: Caller;
  /** An open event stream checks this again, so a revoked token or ended sign-in closes it. */
  readonly stillAuthorized: () => Promise<boolean>;
}

const throttled = () => failure(429, "rate_limited", "Too many sign-in attempts. Wait a minute.");

/** Signs browsers in with the access key, checks API tokens, and limits attempts. */
export const webAuth = (
  settings: { readonly origin: string; readonly accessKeyHash: string },
  tokens: ApiTokens["Service"],
  run: Run,
  limits: typeof defaultWebLimits,
) => {
  const logins = new Map<string, number>();
  const attempts = new Map<string, { count: number; windowStarted: number }>();
  let globalAttempts = { count: 0, windowStarted: 0 };
  const secure = settings.origin.startsWith("https:");
  const cookieName = secure ? "__Host-poppet" : "poppet";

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

  /** The sign-in a request's cookie names, after dropping expired sign-ins. */
  const session = (request: Request): Session => {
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

    return {
      token,
      active: () => token !== undefined && (logins.get(token) ?? 0) > Date.now(),
    };
  };

  const login = async (request: Request, client: string) => {
    const now = Date.now();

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

    return Response.json(
      { ok: true },
      { headers: { "set-cookie": cookie(key, limits.sessionSeconds) } },
    );
  };

  /** Who may make the request, or the response that refuses it. A bearer token wins over a cookie. */
  const authorize = async (
    client: string,
    { active }: Session,
    bearer: string | undefined,
  ): Promise<Access | Response> => {
    if (bearer === undefined) {
      return active()
        ? { caller: webCaller, stillAuthorized: async () => active() }
        : failure(401, "unauthorized", "Sign in to Poppet.");
    }

    const now = Date.now();

    if (overLimit(client, now)) {
      return throttled();
    }

    const name = await run(tokens.verify(bearer));

    if (name === null) {
      recordAttempt(client, now);

      return failure(401, "unauthorized", "Unknown or revoked API token.");
    }

    return {
      caller: { adapter: "api", senderId: name },
      stillAuthorized: async () => (await run(tokens.verify(bearer))) !== null,
    };
  };

  const logout = ({ token }: Session) => {
    if (token) {
      logins.delete(token);
    }

    return Response.json({ ok: true }, { headers: { "set-cookie": cookie("", 0) } });
  };

  return { session, login, authorize, logout };
};
