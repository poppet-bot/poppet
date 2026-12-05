import { defineRule } from "@oxlint/plugins";
import type { ESTree } from "@oxlint/plugins";

const effectRunMethods = new Set([
  "runPromise",
  "runPromiseExit",
  "runSync",
  "runSyncExit",
  "runFork",
]);

export const isEffectRunCall = (node: ESTree.CallExpression): boolean => {
  const callee = node.callee;

  if (
    callee.type !== "MemberExpression" ||
    callee.computed ||
    callee.property.type !== "Identifier"
  ) {
    return false;
  }

  return (
    callee.object.type === "Identifier" &&
    callee.object.name === "Effect" &&
    effectRunMethods.has(callee.property.name)
  );
};

export const noEffectRunInServicesRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description: "Keep Effect.run* execution at the process boundary.",
    },
    messages: {
      effectRun:
        "Keep Effect.run* out of application services. Compose with Effect.gen, use Ref.setUnsafe for sync Ref updates, or capture services with Effect.runPromiseWith / Effect.runPromiseExitWith / Effect.runForkWith(services).",
    },
  },
  createOnce(context) {
    return {
      CallExpression(node) {
        if (isEffectRunCall(node)) {
          context.report({ node, messageId: "effectRun" });
        }
      },
    };
  },
});
