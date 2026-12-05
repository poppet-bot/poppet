import { eslintCompatPlugin } from "@oxlint/plugins";

import { requireFetchRedirectRule } from "./rules/require-fetch-redirect.ts";
import { useConfiguredBoundsRule } from "./rules/use-configured-bounds.ts";

const poppetPlugin = eslintCompatPlugin({
  meta: { name: "poppet" },
  rules: {
    "require-fetch-redirect": requireFetchRedirectRule,
    "use-configured-bounds": useConfiguredBoundsRule,
  },
});

export default poppetPlugin;
