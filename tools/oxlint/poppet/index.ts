import { eslintCompatPlugin } from "@oxlint/plugins";

import { useConfiguredBoundsRule } from "./rules/use-configured-bounds.ts";

const poppetPlugin = eslintCompatPlugin({
  meta: { name: "poppet" },
  rules: {
    "use-configured-bounds": useConfiguredBoundsRule,
  },
});

export default poppetPlugin;
