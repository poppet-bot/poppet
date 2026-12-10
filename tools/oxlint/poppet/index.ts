import { eslintCompatPlugin } from "@oxlint/plugins";

import { noEffectRunInServicesRule } from "./rules/no-effect-run-in-services.ts";
import { noFixedTestWaitRule } from "./rules/no-fixed-test-wait.ts";
import { requireExplicitSpawnEnvRule } from "./rules/require-explicit-spawn-env.ts";
import { requireFetchRedirectRule } from "./rules/require-fetch-redirect.ts";
import { requireTestConditionRule } from "./rules/require-test-condition.ts";
import { useConfiguredBoundsRule } from "./rules/use-configured-bounds.ts";
import { useQuotedProcessDetailRule } from "./rules/use-quoted-process-detail.ts";
import { useSharedTextRule } from "./rules/use-shared-text.ts";
import { useTestAppConfigRule } from "./rules/use-test-app-config.ts";

const poppetPlugin = eslintCompatPlugin({
  meta: { name: "poppet" },
  rules: {
    "no-effect-run-in-services": noEffectRunInServicesRule,
    "no-fixed-test-wait": noFixedTestWaitRule,
    "require-explicit-spawn-env": requireExplicitSpawnEnvRule,
    "require-fetch-redirect": requireFetchRedirectRule,
    "require-test-condition": requireTestConditionRule,
    "use-configured-bounds": useConfiguredBoundsRule,
    "use-quoted-process-detail": useQuotedProcessDetailRule,
    "use-shared-text": useSharedTextRule,
    "use-test-app-config": useTestAppConfigRule,
  },
});

export default poppetPlugin;
