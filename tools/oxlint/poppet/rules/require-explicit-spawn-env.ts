import { defineRule } from "@oxlint/plugins";
import type { ESTree } from "@oxlint/plugins";

const isProcessEnv = (node: ESTree.Node): boolean =>
  node.type === "MemberExpression" &&
  !node.computed &&
  node.object.type === "Identifier" &&
  node.object.name === "process" &&
  node.property.type === "Identifier" &&
  node.property.name === "env";

const spreadsProcessEnv = (node: ESTree.Node): boolean => {
  if (isProcessEnv(node)) {
    return true;
  }

  if (node.type !== "ObjectExpression") {
    return false;
  }

  return node.properties.some(
    (property) => property.type === "SpreadElement" && spreadsProcessEnv(property.argument),
  );
};

const propertyName = (
  property: ESTree.ObjectProperty | ESTree.ObjectMethodProperty,
): string | null => {
  if (property.computed || property.kind !== "init" || property.method) {
    return null;
  }

  if (property.key.type === "Identifier") {
    return property.key.name;
  }

  if (property.key.type === "Literal" && property.key.value === "env") {
    return "env";
  }

  return null;
};

const hasExplicitAllowlist = (options: ESTree.Expression): boolean => {
  if (options.type !== "ObjectExpression") {
    return false;
  }

  for (const property of options.properties) {
    if (property.type === "SpreadElement" || property.kind !== "init" || property.method) {
      continue;
    }

    if (propertyName(property) !== "env") {
      continue;
    }

    return !spreadsProcessEnv(property.value);
  }

  return false;
};

const isSpawnCallee = (callee: ESTree.Expression): boolean => {
  if (callee.type === "Identifier") {
    return callee.name === "spawn" || callee.name === "spawnSync";
  }

  return (
    callee.type === "MemberExpression" &&
    !callee.computed &&
    callee.object.type === "Identifier" &&
    callee.object.name === "Bun" &&
    callee.property.type === "Identifier" &&
    (callee.property.name === "spawn" || callee.property.name === "spawnSync")
  );
};

const optionsArgument = (node: ESTree.CallExpression): ESTree.Expression | null => {
  const last = node.arguments.at(-1);

  return last?.type === "ObjectExpression" ? last : null;
};

export const inheritsParentEnvironment = (node: ESTree.CallExpression): boolean => {
  if (node.callee.type === "Super" || node.callee.type === "V8IntrinsicExpression") {
    return false;
  }

  if (!isSpawnCallee(node.callee)) {
    return false;
  }

  const options = optionsArgument(node);

  return options === null || !hasExplicitAllowlist(options);
};

export const requireExplicitSpawnEnvRule = defineRule({
  meta: {
    type: "problem",
    messages: {
      inherit:
        "Pass env from childEnvironment in @poppet/io. Do not omit env or spread process.env into a child process.",
    },
  },
  createOnce(context) {
    return {
      CallExpression(node) {
        if (inheritsParentEnvironment(node)) {
          context.report({ node, messageId: "inherit" });
        }
      },
    };
  },
});
