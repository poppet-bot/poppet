import cloudflare from "@cloudflare/oxlint-config";
import { defineConfig } from "oxlint";

export default defineConfig({
  extends: [cloudflare],
  env: cloudflare.env,
  options: {
    reportUnusedDisableDirectives: "error",
    typeAware: true,
  },
  ignorePatterns: [
    ...(cloudflare.ignorePatterns ?? []),
    ".agent/**",
    ".agents/**",
    ".claude/**",
    ".codex/**",
    ".continue/**",
    ".cursor/**",
    ".gemini/**",
    ".opencode/**",
    ".pi/**",
    ".roo/**",
    ".windsurf/**",
    "tools/oxlint/anti-slop/**",
  ],
  jsPlugins: [
    { name: "poppet", specifier: "./tools/oxlint/poppet/index.ts" },
    { name: "anti-slop", specifier: "./tools/oxlint/anti-slop/index.ts" },
    { name: "anti-slop-effect", specifier: "./tools/oxlint/anti-slop/effect/index.ts" },
  ],
  rules: {
    // Effect code uses `.use()` / `.catch()`, and runtime narrowing legitimately uses `instanceof`
    // for Web APIs (Request, URLSearchParams) and error/transport classes.
    "@nkzw/no-instanceof": "off",
    "no-console": "error",
    "react-hooks/rules-of-hooks": "off",
    "unicorn/catch-error-name": ["error", { ignore: ["^cause$"] }],
    "unicorn/prefer-top-level-await": "off",

    // Project anti-slop and Effect rules.
    "anti-slop/no-module-mocking": "error",
    "anti-slop/no-runtime-typeof": "error",
    "anti-slop/no-shape-in-symbol-names": "error",
    "anti-slop/no-unknown-parameters": "error",
    "anti-slop/require-readable-spacing": "error",
    "anti-slop/require-safety-comment-for-type-assertion": "error",
    "anti-slop-effect/no-manual-effect-error-tag": "error",
    "anti-slop-effect/no-manual-tag-comparison": "error",
    "anti-slop-effect/no-manual-tagged-construction": "error",
    "anti-slop-effect/no-service-constructor-imports": "error",
    "anti-slop-effect/prefer-effect-match": "error",
  },
  overrides: [
    {
      files: ["packages/api/src/client.ts"],
      rules: { "anti-slop/no-runtime-typeof": ["error", { allowInTypeGuards: true }] },
    },
    {
      files: ["packages/**/*.ts", "apps/**/*.ts", "apps/**/*.tsx"],
      excludeFiles: ["**/*.test.ts", "**/*.test.tsx", "packages/io/src/settings.ts"],
      rules: { "poppet/use-configured-bounds": "error" },
    },
    {
      files: ["packages/**/*.ts", "apps/**/*.ts", "apps/**/*.tsx"],
      excludeFiles: ["**/*.test.ts", "**/*.test.tsx", "packages/io/src/text.ts"],
      rules: { "poppet/use-shared-text": "error" },
    },
    {
      files: ["packages/**/*.ts", "apps/**/*.ts", "apps/**/*.tsx"],
      excludeFiles: ["**/*.test.ts", "**/*.test.tsx"],
      rules: { "poppet/require-explicit-spawn-env": "error" },
    },
    {
      // Standalone hook scripts write protocol JSON and refusal messages to stdio.
      files: ["tools/hooks/**/*.ts"],
      rules: { "no-console": "off" },
    },
    {
      // Bun types its async matchers, such as `expect(...).rejects`, as returning void.
      // Match @cloudflare/oxlint-config's relaxed test overrides for JSON.parse and test doubles.
      files: ["**/*.test.ts", "**/*.test.tsx"],
      rules: {
        "poppet/no-fixed-test-wait": "error",
        "poppet/require-test-condition": "error",
        "typescript/await-thenable": "off",
        "typescript/no-unsafe-call": "off",
        "typescript/no-unsafe-return": "off",
        "typescript/no-unsafe-type-assertion": "off",
      },
    },
    {
      // Proxy wrapper around Bun.spawn / Bun.spawnSync overloads.
      files: ["tools/testing/setup.ts"],
      rules: {
        "typescript/no-unsafe-argument": "off",
        "typescript/no-unsafe-assignment": "off",
        "typescript/no-unsafe-call": "off",
        "typescript/no-unsafe-member-access": "off",
        "typescript/no-unsafe-return": "off",
        "typescript/no-unsafe-type-assertion": "off",
      },
    },
    {
      files: ["packages/**/*.ts", "apps/cli/src/**/*.ts"],
      rules: {
        "poppet/require-fetch-redirect": "error",
        "no-restricted-imports": [
          "error",
          {
            patterns: [
              {
                group: ["@poppet/provider-*", "@poppet/provider-*/**"],
                message:
                  "Use the shared provider interface. Concrete providers may only be imported by the registration list.",
              },
              {
                group: ["@poppet/gateway-*", "@poppet/gateway-*/**"],
                message:
                  "Use the shared gateway interface. Concrete gateways may only be imported by the registration list.",
              },
              {
                group: ["@poppet/reviewer-*", "@poppet/reviewer-*/**"],
                message:
                  "Use the shared CommandReviewer interface. Concrete reviewers may only be imported by command-review wiring.",
              },
            ],
          },
        ],
      },
    },
    {
      files: [
        "apps/cli/src/providers.ts",
        "apps/cli/src/commands/gateway/registry.ts",
        "apps/cli/src/command-review.ts",
      ],
      rules: { "no-restricted-imports": "off" },
    },
    {
      files: [
        "**/*.test.ts",
        "**/*.test.tsx",
        "packages/*/src/test/**/*.ts",
        "apps/cli/src/test/**/*.ts",
      ],
      rules: {
        "poppet/require-fetch-redirect": "off",
        "poppet/use-test-app-config": "error",
        "no-restricted-imports": [
          "error",
          {
            patterns: [
              {
                group: [
                  "@poppet/provider-*",
                  "!@poppet/provider-fake",
                  "@poppet/provider-*/**",
                  "!@poppet/provider-fake/**",
                ],
                message:
                  "Use the shared provider interface. Concrete providers may only be imported by the registration list.",
              },
              {
                group: ["@poppet/gateway-*", "@poppet/gateway-*/**"],
                message:
                  "Use the shared gateway interface. Concrete gateways may only be imported by the registration list.",
              },
              {
                group: ["@poppet/reviewer-*", "@poppet/reviewer-*/**"],
                message:
                  "Use the shared CommandReviewer interface. Concrete reviewers may only be imported by command-review wiring.",
              },
            ],
          },
        ],
      },
    },
    {
      files: ["packages/provider-openai/src/test/fixtures/**/*.ts", "apps/cli/src/test/**/*.ts"],
      rules: {
        "anti-slop-effect/no-service-constructor-imports": "off",
      },
    },
    {
      files: ["packages/**/*.ts", "apps/**/*.ts", "apps/**/*.tsx"],
      rules: {
        "poppet/no-effect-run-in-services": "error",
      },
    },
    {
      files: [
        "apps/cli/src/main.ts",
        "apps/cli/src/worker-background.ts",
        "apps/web/src/main.ts",
        "**/*.test.ts",
        "**/*.test.tsx",
        "packages/*/src/test/**/*.ts",
        "apps/cli/src/test/**/*.ts",
      ],
      rules: {
        "poppet/no-effect-run-in-services": "off",
      },
    },
    {
      files: ["packages/**/*.ts", "apps/**/*.ts", "apps/**/*.tsx"],
      excludeFiles: ["**/*.test.ts", "**/*.test.tsx", "packages/io/src/text.ts"],
      rules: { "poppet/use-quoted-process-detail": "error" },
    },
  ],
});
