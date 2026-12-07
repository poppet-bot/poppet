import { describe, expect, test } from "bun:test";

import type { ESTree } from "@oxlint/plugins";

import { isHandRolledAppConfig } from "./use-test-app-config.ts";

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

const member = (object: string, property: string): ESTree.StaticMemberExpression => ({
  ...span,
  type: "MemberExpression",
  object: identifier(object),
  property: { ...span, type: "Identifier", name: property, parent: program },
  optional: false,
  computed: false,
  parent: program,
});

const object: ESTree.ObjectExpression = {
  ...span,
  type: "ObjectExpression",
  properties: [],
  parent: program,
};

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

describe("isHandRolledAppConfig", () => {
  test("when Layer.succeed passes an AppConfig object literal, flags the call", () => {
    expect(
      isHandRolledAppConfig(call(member("Layer", "succeed"), identifier("AppConfig"), object)),
    ).toBe(true);
  });

  test("when Layer.succeed passes a satisfied AppConfig object literal, flags the call", () => {
    const satisfied: ESTree.TSSatisfiesExpression = {
      ...span,
      type: "TSSatisfiesExpression",
      expression: object,
      typeAnnotation: { ...span, type: "TSAnyKeyword", parent: program },
      parent: program,
    };

    expect(
      isHandRolledAppConfig(call(member("Layer", "succeed"), identifier("AppConfig"), satisfied)),
    ).toBe(true);
  });

  test("when Layer.succeed passes a non-literal value for AppConfig, allows the call", () => {
    expect(
      isHandRolledAppConfig(
        call(member("Layer", "succeed"), identifier("AppConfig"), identifier("settings")),
      ),
    ).toBe(false);
  });

  test("when Layer.succeed provides a different service, allows the call", () => {
    expect(
      isHandRolledAppConfig(call(member("Layer", "succeed"), identifier("ChatSettings"), object)),
    ).toBe(false);
  });

  test("when Layer.effect provides AppConfig, allows the call", () => {
    expect(
      isHandRolledAppConfig(call(member("Layer", "effect"), identifier("AppConfig"), object)),
    ).toBe(false);
  });
});
