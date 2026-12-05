import { describe, expect, test } from "bun:test";

import type { ESTree } from "@oxlint/plugins";

import { isEffectRunCall } from "./no-effect-run-in-services.ts";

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

const member = (object: string, property: string, computed = false): ESTree.MemberExpression =>
  computed
    ? {
        ...span,
        type: "MemberExpression",
        object: identifier(object),
        property: identifier(property),
        optional: false,
        computed: true,
        parent: program,
      }
    : {
        ...span,
        type: "MemberExpression",
        object: identifier(object),
        property: { ...span, type: "Identifier", name: property, parent: program },
        optional: false,
        computed: false,
        parent: program,
      };

const call = (callee: ESTree.Expression): ESTree.CallExpression => ({
  ...span,
  type: "CallExpression",
  callee,
  arguments: [],
  optional: false,
  parent: program,
});

describe("isEffectRunCall", () => {
  test.each(["runPromise", "runPromiseExit", "runSync", "runSyncExit", "runFork"] as const)(
    "when the callee is Effect.%s, flags the call",
    (method) => {
      expect(isEffectRunCall(call(member("Effect", method)))).toBe(true);
    },
  );

  test.each(["runPromiseWith", "runPromiseExitWith", "runForkWith"] as const)(
    "when the callee is Effect.%s, allows the call",
    (method) => {
      expect(isEffectRunCall(call(member("Effect", method)))).toBe(false);
    },
  );

  test("when the object is not Effect, allows the call", () => {
    expect(isEffectRunCall(call(member("runtime", "runPromise")))).toBe(false);
  });

  test("when the member is computed, allows the call", () => {
    expect(isEffectRunCall(call(member("Effect", "runPromise", true)))).toBe(false);
  });
});
