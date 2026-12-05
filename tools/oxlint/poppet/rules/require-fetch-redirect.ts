import { defineRule } from "@oxlint/plugins";
import type { ESTree } from "@oxlint/plugins";

const isGlobalFetchCall = (callee: ESTree.Expression): boolean => {
  if (callee.type === "Identifier") {
    return callee.name === "fetch";
  }

  return (
    callee.type === "MemberExpression" &&
    !callee.computed &&
    callee.object.type === "Identifier" &&
    callee.object.name === "globalThis" &&
    callee.property.type === "Identifier" &&
    callee.property.name === "fetch"
  );
};

const isExplicitSafeRedirect = (node: ESTree.Expression): boolean => {
  if (node.type === "Literal") {
    return node.value === "error" || node.value === "manual";
  }

  if (node.type === "TSAsExpression" || node.type === "TSSatisfiesExpression") {
    return isExplicitSafeRedirect(node.expression);
  }

  if (node.type === "ConditionalExpression") {
    return isExplicitSafeRedirect(node.consequent) && isExplicitSafeRedirect(node.alternate);
  }

  return false;
};

const propertyName = (
  property: ESTree.ObjectProperty | ESTree.ObjectMethodProperty,
): string | null => {
  if (property.computed) {
    return null;
  }

  if (property.key.type === "Identifier") {
    return property.key.name;
  }

  if (property.key.type === "Literal" && property.key.value === "redirect") {
    return "redirect";
  }

  return null;
};

const hasExplicitSafeRedirect = (argument: ESTree.Argument | undefined): boolean => {
  if (argument?.type !== "ObjectExpression") {
    return false;
  }

  let safe = false;

  for (const property of argument.properties) {
    if (property.type === "SpreadElement") {
      safe = false;
      continue;
    }

    if (property.kind !== "init" || property.method) {
      continue;
    }

    if (propertyName(property) === "redirect") {
      safe = isExplicitSafeRedirect(property.value);
    }
  }

  return safe;
};

export const isUnsafeFetchCall = (node: ESTree.CallExpression): boolean => {
  if (node.callee.type === "Super" || node.callee.type === "V8IntrinsicExpression") {
    return false;
  }

  return isGlobalFetchCall(node.callee) && !hasExplicitSafeRedirect(node.arguments[1]);
};

export const requireFetchRedirectRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Require fetch() calls to pass an explicit safe redirect policy ('error' or 'manual').",
    },
    messages: {
      missingRedirect:
        'Pass an explicit redirect ("error" or "manual") to fetch() so redirects cannot silently follow across hosts or forward credentials.',
    },
  },
  createOnce(context) {
    return {
      CallExpression(node) {
        if (isUnsafeFetchCall(node)) {
          context.report({ node, messageId: "missingRedirect" });
        }
      },
    };
  },
});
