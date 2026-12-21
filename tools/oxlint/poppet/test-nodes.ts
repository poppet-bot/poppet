import type { ESTree } from "@oxlint/plugins";

const range: [number, number] = [0, 0];

export const span = {
  start: 0,
  end: 0,
  range,
  loc: { start: { line: 1, column: 0 }, end: { line: 1, column: 0 } },
};

export const program: ESTree.Program = {
  ...span,
  type: "Program",
  body: [],
  sourceType: "module",
  comments: [],
  tokens: [],
  parent: null,
};

export const identifier = (name: string): ESTree.IdentifierReference => ({
  ...span,
  type: "Identifier",
  name,
  parent: program,
});

export const literal = (value: string): ESTree.StringLiteral => ({
  ...span,
  type: "Literal",
  value,
  raw: JSON.stringify(value),
  parent: program,
});

export const member = (object: string, property: string): ESTree.StaticMemberExpression => ({
  ...span,
  type: "MemberExpression",
  object: identifier(object),
  property: { ...span, type: "Identifier", name: property, parent: program },
  optional: false,
  computed: false,
  parent: program,
});

export const call = (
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

export const property = (name: string, value: ESTree.Expression): ESTree.ObjectProperty => ({
  ...span,
  type: "Property",
  key: { ...span, type: "Identifier", name, parent: program },
  value,
  kind: "init",
  method: false,
  shorthand: false,
  computed: false,
  parent: program,
});

export const spread = (argument: ESTree.Expression): ESTree.SpreadElement => ({
  ...span,
  type: "SpreadElement",
  argument,
  parent: program,
});

export const object = (
  ...properties: Array<ESTree.ObjectPropertyKind>
): ESTree.ObjectExpression => ({
  ...span,
  type: "ObjectExpression",
  properties,
  parent: program,
});
