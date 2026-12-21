import { describe, expect, test } from "bun:test";

import type { ESTree } from "@oxlint/plugins";

import { call, identifier, member, program, span } from "../test-nodes.ts";
import { isEffectRunCall } from "./no-effect-run-in-services.ts";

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
    const computed: ESTree.MemberExpression = {
      ...span,
      type: "MemberExpression",
      object: identifier("Effect"),
      property: identifier("runPromise"),
      optional: false,
      computed: true,
      parent: program,
    };

    expect(isEffectRunCall(call(computed))).toBe(false);
  });
});
