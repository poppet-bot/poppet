import { defineRule } from "@oxlint/plugins";
import { parseSync, Visitor } from "oxc-parser";
import type { Node, Statement, Directive, Expression, VisitorObject } from "oxc-parser";

type Bindings = Map<string, Node>;

const member = (node: Node, object: string, property: string) =>
  node.type === "MemberExpression" &&
  !node.computed &&
  node.object.type === "Identifier" &&
  node.object.name === object &&
  node.property.type === "Identifier" &&
  node.property.name === property;

const result = (node: Node | null | undefined, executor = false): Node | undefined => {
  if (
    node?.type !== "ArrowFunctionExpression" &&
    node?.type !== "FunctionExpression" &&
    node?.type !== "FunctionDeclaration"
  ) {
    return undefined;
  }

  if (node.body?.type !== "BlockStatement") {
    return node.body ?? undefined;
  }

  const [only] = node.body.body;

  if (node.body.body.length === 1) {
    if (only?.type === "ReturnStatement") {
      return only.argument ?? undefined;
    }

    if (executor && only?.type === "ExpressionStatement") {
      return only.expression;
    }
  }

  return undefined;
};

const isDelay = (
  node: Node | null | undefined,
  bindings: Bindings,
  seen = new Set<Node>(),
): boolean => {
  if (!node || seen.has(node)) {
    return false;
  }

  seen.add(node);

  if (node.type === "Identifier") {
    return isDelay(bindings.get(node.name), bindings, seen);
  }

  if (
    node.type === "NewExpression" &&
    node.callee.type === "Identifier" &&
    node.callee.name === "Promise"
  ) {
    const [executor] = node.arguments;
    const timer = result(executor, true);

    const resolve =
      executor?.type === "ArrowFunctionExpression" || executor?.type === "FunctionExpression"
        ? executor.params[0]
        : null;

    return (
      timer?.type === "CallExpression" &&
      timer.callee.type === "Identifier" &&
      timer.callee.name === "setTimeout" &&
      resolve?.type === "Identifier" &&
      timer.arguments[0]?.type === "Identifier" &&
      timer.arguments[0].name === resolve.name
    );
  }

  if (node.type !== "CallExpression") {
    return false;
  }

  const { callee } = node;

  if (member(callee, "Effect", "sleep") || member(callee, "Bun", "sleep")) {
    return true;
  }

  if (member(callee, "Effect", "runPromise")) {
    return isDelay(node.arguments[0], bindings, seen);
  }

  if (member(callee, "Effect", "promise")) {
    return isDelay(result(node.arguments[0]), bindings, seen);
  }

  if (callee.type !== "Identifier") {
    return false;
  }

  const fn = bindings.get(callee.name);

  return fn?.type === "ImportSpecifier" || isDelay(result(fn), bindings, seen);
};

type Report = (start: number, end: number) => void;

const waitVisitor = (report: Report): VisitorObject => {
  const scopes: Array<Bindings> = [];
  let bindings: Bindings = new Map();
  const polling = new Set<Node>();

  const enter = (block: { body: ReadonlyArray<Statement | Directive> }) => {
    scopes.push(bindings);
    bindings = new Map(bindings);

    for (const statement of block.body) {
      if (
        statement.type === "ImportDeclaration" &&
        ["node:timers/promises", "timers/promises", "bun"].includes(statement.source.value)
      ) {
        const timer = statement.source.value === "bun" ? "sleep" : "setTimeout";

        for (const specifier of statement.specifiers) {
          if (
            specifier.type === "ImportSpecifier" &&
            specifier.imported.type === "Identifier" &&
            specifier.imported.name === timer
          ) {
            bindings.set(specifier.local.name, specifier);
          }
        }
      }

      if (statement.type === "FunctionDeclaration" && statement.id) {
        bindings.set(statement.id.name, statement);
      }

      if (statement.type === "VariableDeclaration") {
        for (const decl of statement.declarations) {
          if (decl.id.type === "Identifier" && decl.init) {
            bindings.set(decl.id.name, decl.init);
          }
        }
      }
    }
  };

  const loop = (node: { type: string; body: Statement; test: Expression | null }) => {
    const statements = node.body.type === "BlockStatement" ? node.body.body : [node.body];

    let rechecks =
      node.test !== null && node.test.type !== "Literal" && node.type !== "ForStatement";

    for (const statement of statements) {
      if (statement.type === "IfStatement") {
        const branch = statement.consequent;
        const exits = branch.type === "BlockStatement" ? branch.body : [branch];
        rechecks ||= exits.some(
          (exit) =>
            exit.type === "ReturnStatement" ||
            exit.type === "BreakStatement" ||
            exit.type === "ThrowStatement",
        );
      }

      if (rechecks && statement.type === "ExpressionStatement") {
        polling.add(statement.expression);
      }
    }
  };

  const check = (node: Extract<Node, { type: "AwaitExpression" | "YieldExpression" }>) => {
    if (!polling.has(node) && isDelay(node.argument, bindings)) {
      report(node.start, node.end);
    }
  };

  return {
    Program: enter,
    BlockStatement: enter,
    "BlockStatement:exit": () => {
      bindings = scopes.pop() ?? new Map();
    },
    WhileStatement: loop,
    DoWhileStatement: loop,
    ForStatement: loop,
    AwaitExpression: check,
    YieldExpression: check,
    ArrayExpression(node) {
      for (const [index, flag] of node.elements.entries()) {
        if (flag?.type !== "Literal" || (flag.value !== "--eval" && flag.value !== "-e")) {
          continue;
        }

        const arg = node.elements[index + 1];
        const literal = arg?.type === "Identifier" ? bindings.get(arg.name) : arg;
        let script: string;

        if (literal?.type === "TemplateLiteral" && literal.expressions.length === 0) {
          script = literal.quasis[0]?.value.cooked ?? "";
        } else if (literal?.type === "Literal") {
          script = String(literal.value);
        } else {
          continue;
        }

        const offset = literal.start + 1;
        const exact = literal.end - offset - 1 === script.length;

        const embedded = waitVisitor((start, end) =>
          report(exact ? offset + start : literal.start, exact ? offset + end : literal.end),
        );

        new Visitor(embedded).visit(parseSync("eval.ts", script).program);
      }
    },
  };
};

export const fixedTestWaits = (filename: string, source: string) => {
  const waits: Array<{ start: number; end: number }> = [];

  if (/sleep|setTimeout|--eval|["']-e["']/u.test(source)) {
    new Visitor(waitVisitor((start, end) => waits.push({ start, end }))).visit(
      parseSync(filename, source).program,
    );
  }

  return waits;
};

export const noFixedTestWaitRule = defineRule({
  meta: {
    type: "problem",
    messages: {
      fixed:
        "Await the fixture event or use waitForCondition from tools/testing/wait-for-condition.ts.",
    },
  },
  create(context) {
    return {
      Program() {
        for (const { start, end } of fixedTestWaits(context.filename, context.sourceCode.text)) {
          context.report({
            loc: {
              start: context.sourceCode.getLocFromIndex(start),
              end: context.sourceCode.getLocFromIndex(end),
            },
            messageId: "fixed",
          });
        }
      },
    };
  },
});
