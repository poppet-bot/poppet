import { describe, expect, test } from "bun:test";

import type { ESTree } from "@oxlint/plugins";

import { copiesProcessOutputIntoText } from "./use-quoted-process-detail.ts";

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

const literal = (value: string): ESTree.StringLiteral => ({
  ...span,
  type: "Literal",
  value,
  raw: JSON.stringify(value),
  parent: program,
});

const template = (expression: ESTree.Expression): ESTree.TemplateLiteral => ({
  ...span,
  type: "TemplateLiteral",
  quasis: [],
  expressions: [expression],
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

const member = (object: ESTree.Expression, property: string): ESTree.StaticMemberExpression => ({
  ...span,
  type: "MemberExpression",
  object,
  property: { ...span, type: "Identifier", name: property, parent: program },
  optional: false,
  computed: false,
  parent: program,
});

describe("copiesProcessOutputIntoText", () => {
  test("when a template interpolates stderr, reports it", () => {
    expect(copiesProcessOutputIntoText(template(member(identifier("stderr"), "trim")))).toBe(true);
  });

  test("when replaceAll inserts a redaction marker, reports it", () => {
    expect(
      copiesProcessOutputIntoText(
        call(member(identifier("line"), "replaceAll"), [
          identifier("token"),
          literal("[redacted]"),
        ]),
      ),
    ).toBe(true);
  });

  test("when a template calls quotedProcessDetail, accepts it", () => {
    expect(
      copiesProcessOutputIntoText(
        template(
          call(identifier("quotedProcessDetail"), [identifier("stderr"), identifier("secrets")]),
        ),
      ),
    ).toBe(false);
  });
});
