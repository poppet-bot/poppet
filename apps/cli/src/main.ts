#!/usr/bin/env bun
import { BunRuntime } from "@effect/platform-bun";
import { ConfigProvider, Console, Effect } from "effect";

import { run } from "#src/cli";
import { backgroundWorkerFlag, startBackgroundWorker } from "#src/worker-background";

const args = Bun.argv.slice(2);

if (Bun.isStandaloneExecutable && args.length === 1 && args[0] === backgroundWorkerFlag) {
  process.exitCode = await startBackgroundWorker(["worker", "run"]);
} else {
  BunRuntime.runMain(
    run(args).pipe(
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromEnv({ preserveEmptyStrings: true }),
      ),
      Effect.catch((error) =>
        Effect.gen(function* () {
          yield* Console.error(error.message);
          process.exitCode = 1;
        }),
      ),
    ),
  );
}
