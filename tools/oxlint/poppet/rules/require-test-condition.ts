import { defineRule } from "@oxlint/plugins";
import type { ESTree } from "@oxlint/plugins";

const bunTests = new Set(["test", "it", "xtest", "xit"]);

export const requireTestConditionRule = defineRule({
  meta: {
    type: "problem",
    messages: { title: "Name the test 'when <condition>, <expected result>'." },
  },
  create(context) {
    const names = new Set(bunTests);
    const namespaces = new Set<string>();

    const isTest = (callee: ESTree.Node): boolean => {
      if (callee.type === "CallExpression") {
        return isTest(callee.callee);
      }

      if (callee.type === "MemberExpression") {
        return (
          isTest(callee.object) ||
          (callee.object.type === "Identifier" &&
            namespaces.has(callee.object.name) &&
            callee.property.type === "Identifier" &&
            bunTests.has(callee.property.name))
        );
      }

      return callee.type === "Identifier" && names.has(callee.name);
    };

    return {
      ImportDeclaration(node) {
        if (node.source.value !== "bun:test") {
          return;
        }

        for (const specifier of node.specifiers) {
          if (specifier.type === "ImportNamespaceSpecifier") {
            namespaces.add(specifier.local.name);
          } else if (
            specifier.type === "ImportSpecifier" &&
            specifier.imported.type === "Identifier" &&
            bunTests.has(specifier.imported.name)
          ) {
            names.add(specifier.local.name);
          }
        }
      },
      CallExpression(node) {
        const { callee } = node;

        if (
          !isTest(callee) ||
          (callee.type === "MemberExpression" &&
            callee.property.type === "Identifier" &&
            /^(?:each|if|skipIf|todoIf|failingIf|concurrentIf|serialIf)$/u.test(
              callee.property.name,
            ))
        ) {
          return;
        }

        const [title] = node.arguments;

        let name = "";

        if (title?.type === "Literal") {
          name = String(title.value);
        } else if (title?.type === "TemplateLiteral") {
          name = title.quasis.map((part) => part.value.cooked).join("…");
        }

        if (!/^when [^,]*[^,\s][^,]*, \S/u.test(name)) {
          context.report({ node: title ?? node, messageId: "title" });
        }
      },
    };
  },
});
