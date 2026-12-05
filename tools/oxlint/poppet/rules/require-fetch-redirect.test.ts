import { describe, expect, test } from "bun:test";

import type { ESTree } from "@oxlint/plugins";

import { isUnsafeFetchCall } from "./require-fetch-redirect.ts";

const range: [number, number] = [0, 0];

const span = {
  start: 0,
  end: 0,
  range,
  loc: { start: { line: 1, column: 0 }, end: { line: 1, column: 0 } },
};

const program: ESTree.Program = {
  ...span,
  type: "Program",
  body: [],
  sourceType: "module",
  comments: [],
  tokens: [],
  parent: null,
};

const identifier = (name: string): ESTree.IdentifierReference => ({
  ...span,
  type: "Identifier",
  name,
  parent: program,
});

const stringLiteral = (value: string): ESTree.StringLiteral => ({
  ...span,
  type: "Literal",
  value,
  raw: JSON.stringify(value),
  parent: program,
});

const member = (object: string, property: string): ESTree.StaticMemberExpression => ({
  ...span,
  type: "MemberExpression",
  object: identifier(object),
  property: { ...span, type: "Identifier", name: property, parent: program },
  optional: false,
  computed: false,
  parent: program,
});

const prop = (key: string, value: ESTree.Expression): ESTree.ObjectProperty => ({
  ...span,
  type: "Property",
  kind: "init",
  key: { ...span, type: "Identifier", name: key, parent: program },
  value,
  method: false,
  shorthand: false,
  computed: false,
  parent: program,
});

const spread = (name: string): ESTree.SpreadElement => ({
  ...span,
  type: "SpreadElement",
  argument: identifier(name),
  parent: program,
});

const object = (...properties: Array<ESTree.ObjectPropertyKind>): ESTree.ObjectExpression => ({
  ...span,
  type: "ObjectExpression",
  properties,
  parent: program,
});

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

const call = (
  callee: ESTree.Expression,
  ...args: Array<ESTree.Argument>
): ESTree.CallExpression => ({
  ...span,
  type: "CallExpression",
  callee,
  arguments: args,
  optional: false,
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
            stringLiteral("https://example.com"),
            object(prop("redirect", stringLiteral(mode))),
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
            spread("init"),
            prop("redirect", conditional(stringLiteral("manual"), stringLiteral("error"))),
          ),
        ),
      ),
    ).toBe(false);
  });

  test("when fetch omits the options argument, flags the call", () => {
    expect(isUnsafeFetchCall(call(identifier("fetch"), stringLiteral("https://example.com")))).toBe(
      true,
    );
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
          object(prop("redirect", stringLiteral("follow"))),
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
          object(prop("redirect", stringLiteral("error")), spread("init")),
        ),
      ),
    ).toBe(true);
  });

  test("when an unrelated object method is named fetch, ignores the call", () => {
    expect(isUnsafeFetchCall(call(member("channels", "fetch"), stringLiteral("123")))).toBe(false);
  });
});
