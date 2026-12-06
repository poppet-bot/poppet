import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { BunRuntime } from "@effect/platform-bun";
import type { GatewayRegistration } from "@poppet/gateway";
import { invalidRequest } from "@poppet/provider";
import { fakeProviderRegistration, parseFakeScript } from "@poppet/provider-fake";
import { ConfigProvider, Console, Effect, Schema } from "effect";

import { makeCLI } from "#src/cli";
import type { ChatWriter } from "#src/commands/chat/chat";
import { gateways as defaultGateways } from "#src/commands/gateway/registry";
import { providers as shippedProviders } from "#src/providers";

export const FAKE_SCRIPT_ENV = "POPPET_FAKE_SCRIPT";

export const loadFakeScriptFile = (scriptPath: string | undefined) =>
  Effect.gen(function* () {
    if (!scriptPath || scriptPath.trim() === "") {
      return yield* Effect.fail(
        invalidRequest(
          "fake",
          `Missing fake script path. Pass --script or set ${FAKE_SCRIPT_ENV}.`,
        ),
      );
    }

    const raw = yield* Effect.tryPromise({
      try: () => readFile(scriptPath, "utf8"),
      catch: () => invalidRequest("fake", `Cannot read fake script "${scriptPath}".`),
    });

    return yield* parseFakeScript(raw, scriptPath, "fake");
  });

export interface FakeLauncherOptions {
  readonly scriptPath: string | undefined;
  readonly dataDirectory: string;
  readonly gateways?: ReadonlyArray<GatewayRegistration>;
  readonly write?: ChatWriter;
}

export const createFakeLauncher = (options: FakeLauncherOptions) =>
  Effect.gen(function* () {
    const script = yield* loadFakeScriptFile(options.scriptPath);
    const defaultModel = script.models?.[0] ?? "fake-model";

    yield* Effect.tryPromise({
      try: async () => {
        await mkdir(options.dataDirectory, { recursive: true, mode: 0o700 });
        const configPath = join(options.dataDirectory, "config.json");
        let existing: Schema.JsonObject = {};

        try {
          const text = await readFile(configPath, "utf8");
          existing = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.JsonObject))(text);
        } catch {
          // No existing config file yet.
        }

        await writeFile(
          configPath,
          `${JSON.stringify(Object.assign({}, existing, { provider: "fake", model: defaultModel }), null, 2)}\n`,
          { mode: 0o600 },
        );
      },
      catch: () =>
        invalidRequest("fake", `Cannot configure fake provider in "${options.dataDirectory}".`),
    });

    const { registration, fake } = fakeProviderRegistration({
      id: "fake",
      name: script.name ?? options.scriptPath ?? "fake",
      models: script.models ?? [defaultModel],
      turns: script.turns,
      repeatLast: script.repeatLast ?? false,
      defaultModel,
    });

    const cli = makeCLI(
      [registration, ...shippedProviders],
      options.write,
      undefined,
      options.gateways ?? defaultGateways,
    );

    const configuration = ConfigProvider.fromEnv({
      env: { POPPET_DATA_DIR: options.dataDirectory },
      preserveEmptyStrings: true,
    });

    return {
      fake,
      registration,
      dataDirectory: options.dataDirectory,
      run: (args: ReadonlyArray<string>) =>
        cli(args).pipe(Effect.provideService(ConfigProvider.ConfigProvider, configuration)),
    };
  });

if (import.meta.main) {
  const argv = Bun.argv.slice(2);
  let scriptPath = process.env[FAKE_SCRIPT_ENV];
  const cliArgs: Array<string> = [];

  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];

    if (arg === undefined) {
      continue;
    }

    if (arg === "--script" && index + 1 < argv.length) {
      scriptPath = argv[++index];
    } else {
      cliArgs.push(arg);
    }
  }

  const dataDirectory = process.env.POPPET_DATA_DIR ?? "";

  if (dataDirectory === "") {
    process.stderr.write("POPPET_DATA_DIR must be set to an isolated directory.\n");
    process.exit(1);
  }

  BunRuntime.runMain(
    createFakeLauncher({ scriptPath, dataDirectory }).pipe(
      Effect.flatMap((launcher) => launcher.run(cliArgs)),
      Effect.catch((error) =>
        Effect.gen(function* () {
          yield* Console.error(error.message);
          process.exitCode = 1;
        }),
      ),
    ),
  );
}
