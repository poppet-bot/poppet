import { defineRule } from "@oxlint/plugins";

export const useSharedTextRule = defineRule({
  meta: {
    type: "problem",
    messages: {
      prefix: "Use textPrefix from @poppet/io to clip a UTF-16 prefix safely.",
      escape: "Use escapeDisplayText from @poppet/io to escape approval text.",
    },
  },
  createOnce(context) {
    return {
      Literal(node) {
        if (!("regex" in node)) {
          return;
        }

        const pattern = node.regex.pattern.toLowerCase();

        if (pattern.includes(String.raw`\ud800-\udbff`)) {
          context.report({ node, messageId: "prefix" });
        }

        if (pattern.includes(String.raw`\u2066-\u2069`)) {
          context.report({ node, messageId: "escape" });
        }
      },
    };
  },
});
