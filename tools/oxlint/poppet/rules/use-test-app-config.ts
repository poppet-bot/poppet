import { defineRule } from "@oxlint/plugins";
import type { ESTree } from "@oxlint/plugins";

const isLayerSucceed = (callee: ESTree.Expression): boolean =>
  callee.type === "MemberExpression" &&
  !callee.computed &&
  callee.object.type === "Identifier" &&
  callee.object.name === "Layer" &&
  callee.property.type === "Identifier" &&
  callee.property.name === "succeed";

const isObjectLiteral = (argument: ESTree.Argument | undefined): boolean => {
  if (!argument || argument.type === "SpreadElement") {
    return false;
  }

  if (argument.type === "TSAsExpression" || argument.type === "TSSatisfiesExpression") {
    return isObjectLiteral(argument.expression);
  }

  return argument.type === "ObjectExpression";
};

export const isHandRolledAppConfig = (node: ESTree.CallExpression): boolean => {
  if (node.callee.type === "Super" || node.callee.type === "V8IntrinsicExpression") {
    return false;
  }

  const [service, value] = node.arguments;

  return (
    isLayerSucceed(node.callee) &&
    service?.type === "Identifier" &&
    service.name === "AppConfig" &&
    isObjectLiteral(value)
  );
};

export const useTestAppConfigRule = defineRule({
  meta: {
    type: "suggestion",
    docs: {
      description:
        "Require tests to use testAppConfig from tools/testing/app-config.ts instead of hand-rolling Layer.succeed(AppConfig, { ... }).",
    },
    messages: {
      useHelper:
        "Use testAppConfig from tools/testing/app-config.ts instead of hand-rolling Layer.succeed(AppConfig, { ... }).",
    },
  },
  createOnce(context) {
    return {
      CallExpression(node) {
        if (isHandRolledAppConfig(node)) {
          context.report({ node, messageId: "useHelper" });
        }
      },
    };
  },
});
