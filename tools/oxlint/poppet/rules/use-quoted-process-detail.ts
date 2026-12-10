import { defineRule } from "@oxlint/plugins";
import type { ESTree } from "@oxlint/plugins";

const isProcessOutputName = (name: string) => name === "stderr" || name === "stdout";

const isQuotedProcessDetailCall = (node: ESTree.CallExpression) =>
  node.callee.type === "Identifier" && node.callee.name === "quotedProcessDetail";

const quotesRawProcessOutput = (node: ESTree.Node): boolean => {
  switch (node.type) {
    case "Identifier":
      return isProcessOutputName(node.name);
    case "MemberExpression":
      return (
        (!node.computed &&
          node.property.type === "Identifier" &&
          isProcessOutputName(node.property.name)) ||
        quotesRawProcessOutput(node.object)
      );
    case "CallExpression":
      if (isQuotedProcessDetailCall(node)) {
        return false;
      }

      return (
        (node.callee.type !== "Super" &&
          node.callee.type !== "V8IntrinsicExpression" &&
          quotesRawProcessOutput(node.callee)) ||
        node.arguments.some(
          (argument) => argument.type !== "SpreadElement" && quotesRawProcessOutput(argument),
        )
      );
    case "ConditionalExpression":
      return (
        quotesRawProcessOutput(node.test) ||
        quotesRawProcessOutput(node.consequent) ||
        quotesRawProcessOutput(node.alternate)
      );
    case "TemplateLiteral":
      return node.expressions.some((expression) => quotesRawProcessOutput(expression));
    case "LogicalExpression":
    case "BinaryExpression":
      return quotesRawProcessOutput(node.left) || quotesRawProcessOutput(node.right);
    default:
      return false;
  }
};

const isRedactionLiteral = (node: ESTree.Node) =>
  node.type === "Literal" && (node.value === "[redacted]" || node.value === "[REDACTED]");

const replacesWithRedactionMarker = (node: ESTree.CallExpression) => {
  if (
    node.callee.type !== "MemberExpression" ||
    node.callee.computed ||
    node.callee.property.type !== "Identifier" ||
    node.callee.property.name !== "replaceAll"
  ) {
    return false;
  }

  return node.arguments.some(
    (argument) => argument.type !== "SpreadElement" && isRedactionLiteral(argument),
  );
};

export const copiesProcessOutputIntoText = (node: ESTree.Node) => {
  if (node.type === "TemplateLiteral") {
    return quotesRawProcessOutput(node);
  }

  return node.type === "CallExpression" && replacesWithRedactionMarker(node);
};

export const useQuotedProcessDetailRule = defineRule({
  meta: {
    type: "problem",
    messages: {
      quote:
        "Use quotedProcessDetail from @poppet/io to quote child-process output. It redacts secrets and clips the first line.",
    },
  },
  createOnce(context) {
    return {
      TemplateLiteral(node) {
        if (copiesProcessOutputIntoText(node)) {
          context.report({ node, messageId: "quote" });
        }
      },
      CallExpression(node) {
        if (copiesProcessOutputIntoText(node)) {
          context.report({ node, messageId: "quote" });
        }
      },
    };
  },
});
