import { eslintCompatPlugin } from "@oxlint/plugins";

import { noEffectRunInServicesRule } from "./rules/no-effect-run-in-services.ts";
import { requireFetchRedirectRule } from "./rules/require-fetch-redirect.ts";
import { useConfiguredBoundsRule } from "./rules/use-configured-bounds.ts";

const poppetPlugin = eslintCompatPlugin({
  meta: { name: "poppet" },
  rules: {
    "no-effect-run-in-services": noEffectRunInServicesRule,
    "require-fetch-redirect": requireFetchRedirectRule,
    "use-configured-bounds": useConfiguredBoundsRule,
  },
});

export default poppetPlugin;
