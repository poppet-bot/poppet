import { ProviderError } from "@poppet/provider";
import { remoteFailure } from "@poppet/provider/protocol";
import type { RemoteReason } from "@poppet/provider/protocol";
import { Schema } from "effect";

export const issuer = "https://auth.openai.com";

export const resource = "https://api.openai.com/v1";

export const planScope = "chatgpt.tokens.use.direct";

export const requestedScopes =
  "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct";

export const Secret = Schema.RedactedFromValue(Schema.NonEmptyString);

export const Identity = Schema.Struct({
  subject: Schema.NonEmptyString,
  email: Schema.NullOr(Schema.String),
});

export const Credentials = Schema.Struct({
  accessToken: Schema.NullOr(Secret),
  refreshToken: Schema.NullOr(Secret),
  idToken: Secret,
  expiresAt: Schema.NullOr(Schema.Natural),
  scopes: Schema.Array(Schema.NonEmptyString),
});

export const Connection = Schema.Struct({
  version: Schema.Literal(1),
  hostId: Schema.String.check(
    Schema.isPattern(
      /^urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    ),
  ),
  clientId: Schema.NullOr(Schema.NonEmptyString),
  identity: Schema.NullOr(Identity),
  credentials: Schema.NullOr(Credentials),
  pendingRefresh: Schema.optionalKey(Credentials),
  verification: Schema.NullOr(Schema.Struct({ model: Schema.NonEmptyString, at: Schema.Natural })),
});

export type Connection = typeof Connection.Type;

export type Identity = typeof Identity.Type;

export type Credentials = typeof Credentials.Type;

export const chatGPTError = (
  reason: ProviderError["reason"],
  message: string,
  extra?: {
    readonly status?: number | undefined;
    readonly code?: string | undefined;
    readonly requestId?: string | undefined;
  },
) => new ProviderError({ provider: "openai-chatgpt", reason, message, ...extra });

const authenticationCodes = new Set([
  "subscription_sharing_invalid_user",
  "invalid_grant",
  "invalid_refresh_token",
  "token_expired",
  "refresh_token_expired",
  "refresh_token_invalidated",
  "refresh_token_invalid",
  "refresh_token_reused",
]);

const temporaryCodes = new Set([
  "subscription_sharing_usage_unavailable",
  "subscription_sharing_user_unavailable",
]);

export const chatGPTReason: RemoteReason = (status, code) => {
  const normalized = code ?? "";

  if (
    [
      "subscription_sharing_usage_limit_exceeded",
      "insufficient_quota",
      "usage_limit_exceeded",
    ].includes(normalized)
  ) {
    return "quota";
  }

  if (normalized === "subscription_sharing_user_not_eligible") {
    return "permission";
  }

  if (status === 401 || authenticationCodes.has(normalized)) {
    return "authentication";
  }

  if (status === 429) {
    return "rate-limit";
  }

  if ((status !== undefined && status >= 500) || temporaryCodes.has(normalized)) {
    return "temporary";
  }

  if (normalized === "context_length_exceeded") {
    return "context-limit";
  }

  if (status === 403) {
    return "permission";
  }

  return undefined;
};

export const requestFailure = (
  status: number,
  rawCode: string | null = null,
  requestId: string | null = null,
) => remoteFailure("openai-chatgpt", status, rawCode, requestId, chatGPTReason);
