import { describe, expect, test } from "bun:test";

import type { ESTree } from "@oxlint/plugins";

import { inheritsParentEnvironment } from "./require-explicit-spawn-env.ts";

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

const call = (
  callee: ESTree.Expression,
  args: ReadonlyArray<ESTree.Expression>,
): ESTree.CallExpression => ({
  ...span,
  type: "CallExpression",
  callee,
  arguments: [...args],
  optional: false,
  parent: program,
});

const object = (properties: ReadonlyArray<ESTree.ObjectPropertyKind>): ESTree.ObjectExpression => ({
  ...span,
  type: "ObjectExpression",
  properties: [...properties],
  parent: program,
});

const property = (name: string, value: ESTree.Expression): ESTree.ObjectProperty => ({
  ...span,
  type: "Property",
  key: identifier(name),
  value,
  kind: "init",
  method: false,
  shorthand: false,
  computed: false,
  parent: program,
});

const spread = (argument: ESTree.Expression): ESTree.SpreadElement => ({
  ...span,
  type: "SpreadElement",
  argument,
  parent: program,
});

describe("inheritsParentEnvironment", () => {
  test("when spawn omits env, reports the call", () => {
    expect(
      inheritsParentEnvironment(
        call(member("Bun", "spawn"), [
          identifier("command"),
          object([property("stdout", identifier("ignore"))]),
        ]),
      ),
    ).toBe(true);
  });

  test("when env spreads process.env, reports the call", () => {
    expect(
      inheritsParentEnvironment(
        call(member("Bun", "spawn"), [
          identifier("command"),
          object([property("env", object([spread(member("process", "env"))]))]),
        ]),
      ),
    ).toBe(true);
  });

  test("when env is an allowlist call, accepts the call", () => {
    expect(
      inheritsParentEnvironment(
        call(identifier("spawn"), [
          identifier("file"),
          identifier("args"),
          object([property("env", call(identifier("childEnvironment"), []))]),
        ]),
      ),
    ).toBe(false);
  });
});
