import { defineRule } from "@oxlint/plugins";
import type { ESTree } from "@oxlint/plugins";

const fixed = (node: ESTree.Node | null | undefined): boolean => {
  if (node?.type === "Literal") {
    return true;
  }

  return node?.type === "BinaryExpression" && fixed(node.left) && fixed(node.right);
};

export const useConfiguredBoundsRule = defineRule({
  meta: {
    type: "problem",
    messages: {
      setting:
        "Read the timeout or limit from @poppet/io. Define its default and range in packages/io/src/settings.ts.",
    },
  },
  createOnce(context) {
    const report = (node: ESTree.Node) => context.report({ node, messageId: "setting" });

    return {
      CallExpression(node) {
        const { callee } = node;

        if (
          callee.type === "Identifier" &&
          callee.name === "boundedFetch" &&
          fixed(node.arguments[0])
        ) {
          report(node);
        }

        if (
          callee.type !== "MemberExpression" ||
          callee.object.type !== "Identifier" ||
          callee.property.type !== "Identifier"
        ) {
          return;
        }

        const method = `${callee.object.name}.${callee.property.name}`;

        if (
          ["AbortSignal.timeout", "Effect.timeout"].includes(method) &&
          node.arguments.some(fixed)
        ) {
          report(node);
        }
      },
      Property(node) {
        if (node.key.type !== "Identifier") {
          return;
        }

        const value = node.value;

        if (
          node.key.name === "duration" &&
          (fixed(value) ||
            (value.type === "CallExpression" &&
              value.callee.type === "MemberExpression" &&
              value.callee.object.type === "Identifier" &&
              value.callee.object.name === "Duration" &&
              fixed(value.arguments[0])))
        ) {
          report(value);
        }

        if (
          node.key.name === "idleTimeout" &&
          fixed(value) &&
          !(value.type === "Literal" && value.value === 0)
        ) {
          report(value);
        }

        if (node.key.name === "limit" && context.filename.endsWith("/probe.ts") && fixed(value)) {
          report(value);
        }
      },
      VariableDeclarator(node) {
        if (
          node.id.type === "Identifier" &&
          /timeout(?:Seconds|Ms)$/iu.test(node.id.name) &&
          fixed(node.init)
        ) {
          report(node);
        }
      },
    };
  },
});
