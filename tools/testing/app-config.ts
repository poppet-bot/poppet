import { Layer } from "effect";

import { AppConfig } from "../../packages/config/src/config.ts";
import type { Settings } from "../../packages/config/src/config.ts";

export const testAppConfig = (
  dataDirectory: string,
  overrides: Partial<Omit<Settings, "dataDirectory">> = {},
) =>
  Layer.succeed(AppConfig, {
    applicationName: "Test",
    dataDirectory,
    provider: "test-provider",
    providerSelected: true,
    model: "test-model",
    ...overrides,
  });
