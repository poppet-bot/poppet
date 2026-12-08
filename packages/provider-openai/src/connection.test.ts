import { describe, expect, test } from "bun:test";

import { requestFailure } from "#src/connection";

describe("requestFailure", () => {
  test("when remote identifiers contain unsafe text, drops them from the connection error", () => {
    expect(requestFailure(503, "bad code", "bad\u001b[31m")).toMatchObject({
      reason: "temporary",
      code: undefined,
      requestId: undefined,
    });
  });

  test.each([
    [429, "insufficient_quota", "quota"],
    [403, "forbidden", "permission"],
    [400, "subscription_sharing_usage_limit_exceeded", "quota"],
    [400, "subscription_sharing_user_not_eligible", "permission"],
    [400, "subscription_sharing_invalid_user", "authentication"],
    [400, "subscription_sharing_usage_unavailable", "temporary"],
  ] as const)("when OpenAI returns status %d with code %s, reports %s", (status, code, reason) => {
    expect(requestFailure(status, code)).toMatchObject({ reason });
  });
});
