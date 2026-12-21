import { describe, expect, test } from "bun:test";

import type { ESTree } from "@oxlint/plugins";

import {
  call,
  identifier,
  literal,
  member,
  object,
  program,
  property,
  span,
  spread,
} from "../test-nodes.ts";
import { isUnsafeFetchCall } from "./require-fetch-redirect.ts";

const conditional = (
  consequent: ESTree.Expression,
  alternate: ESTree.Expression,
): ESTree.ConditionalExpression => ({
  ...span,
  type: "ConditionalExpression",
  test: identifier("flag"),
  consequent,
  alternate,
  parent: program,
});

describe("isUnsafeFetchCall", () => {
  test.each(["error", "manual"] as const)(
    "when fetch passes redirect %s, allows the call",
    (mode) => {
      expect(
        isUnsafeFetchCall(
          call(
            identifier("fetch"),
            literal("https://example.com"),
            object(property("redirect", literal(mode))),
          ),
        ),
      ).toBe(false);
    },
  );

  test("when fetch passes a conditional choosing between manual and error, allows the call", () => {
    expect(
      isUnsafeFetchCall(
        call(
          member("globalThis", "fetch"),
          identifier("url"),
          object(
            spread(identifier("init")),
            property("redirect", conditional(literal("manual"), literal("error"))),
          ),
        ),
      ),
    ).toBe(false);
  });

  test("when fetch omits the options argument, flags the call", () => {
    expect(isUnsafeFetchCall(call(identifier("fetch"), literal("https://example.com")))).toBe(true);
  });

  test("when fetch forwards an options identifier without setting redirect, flags the call", () => {
    expect(
      isUnsafeFetchCall(call(member("globalThis", "fetch"), identifier("url"), identifier("init"))),
    ).toBe(true);
  });

  test("when fetch sets redirect to follow, flags the call", () => {
    expect(
      isUnsafeFetchCall(
        call(
          identifier("fetch"),
          identifier("url"),
          object(property("redirect", literal("follow"))),
        ),
      ),
    ).toBe(true);
  });

  test("when a trailing spread can overwrite redirect, flags the call", () => {
    expect(
      isUnsafeFetchCall(
        call(
          identifier("fetch"),
          identifier("url"),
          object(property("redirect", literal("error")), spread(identifier("init"))),
        ),
      ),
    ).toBe(true);
  });

  test("when an unrelated object method is named fetch, ignores the call", () => {
    expect(isUnsafeFetchCall(call(member("channels", "fetch"), literal("123")))).toBe(false);
  });
});
