import { describe, expect, test } from "bun:test";

import { quotedProcessDetail } from "#src/text";

describe("quotedProcessDetail", () => {
  test("when stderr has a secret and a later line, quotes the redacted first line", () => {
    const token = "ops_test_service_account_token";
    const detail = quotedProcessDetail(`\n[ERROR] invalid token ${token}\nmore detail\n`, [token]);

    expect(detail).toBe("[ERROR] invalid token [REDACTED]");
    expect(detail).not.toContain(token);
    expect(detail).not.toContain("more detail");
  });

  test("when the secret contains a regular-expression character, redacts it literally", () => {
    expect(quotedProcessDetail("saw a.b and axb", ["a.b"])).toBe("saw [REDACTED] and axb");
  });

  test("when the secret is empty, leaves the line unchanged", () => {
    expect(quotedProcessDetail("plain failure", [""])).toBe("plain failure");
  });

  test("when the cut falls inside a surrogate pair, drops the pair", () => {
    const pair = "\uD800\uDC00";
    const detail = quotedProcessDetail(`${"a".repeat(299)}${pair}`, []);

    expect(detail).toBe("a".repeat(299));
    expect(detail).not.toContain("\uD800");
  });
});
