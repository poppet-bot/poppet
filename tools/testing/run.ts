import { statSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { availableParallelism, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const heavyWeights = new Map<string, number>([
  ["packages/mcp/src/transport.test.ts", 140_000],
  ["packages/mcp/src/service.test.ts", 110_000],
  ["apps/cli/src/commands/mcp/tools.test.ts", 80_000],
  ["apps/cli/src/main.test.ts", 70_000],
]);

const parseArgs = (argv: ReadonlyArray<string>) => {
  let shards: number | null = null;
  const passthrough: Array<string> = [];
  let hasFilter = false;

  for (const arg of argv) {
    if (arg === "--shards") {
      shards = Math.max(1, Math.min(availableParallelism(), 8));
    } else if (arg.startsWith("--shards=")) {
      const parsed = Number.parseInt(arg.slice("--shards=".length), 10);

      if (Number.isFinite(parsed) && parsed > 0) {
        shards = parsed;
      }
    } else {
      passthrough.push(arg);

      if (!arg.startsWith("-")) {
        hasFilter = true;
      }
    }
  }

  return { shards, passthrough, hasFilter };
};

const discoverShards = (count: number) => {
  const files: Array<{ readonly file: string; readonly weight: number }> = [];

  for (const file of new Bun.Glob("{apps,packages,tools}/**/*.test.{ts,tsx}").scanSync(".")) {
    if (!file.includes("node_modules/")) {
      files.push({
        file,
        weight: heavyWeights.get(file) ?? statSync(file).size,
      });
    }
  }

  files.sort((left, right) => right.weight - left.weight);

  const buckets: Array<{ files: Array<string>; weight: number }> = Array.from(
    { length: Math.min(count, files.length) },
    () => ({ files: [], weight: 0 }),
  );

  for (const item of files) {
    buckets.sort((left, right) => left.weight - right.weight);
    const target = buckets[0];

    if (target !== undefined) {
      target.files.push(item.file);
      target.weight += item.weight;
    }
  }

  return {
    totalFiles: files.length,
    buckets: buckets
      .values()
      .map((bucket) => bucket.files)
      .filter((bucket) => bucket.length > 0)
      .toArray(),
  };
};

const testEnv = (home: string) => ({
  PATH: process.env.PATH ?? "",
  HOME: home,
  USERPROFILE: home,
  XDG_CONFIG_HOME: join(home, ".config"),
  TMPDIR: home,
  TEMP: home,
  TMP: home,
  POPPET_TEST_HOME: home,
  DO_NOT_TRACK: "1",
  NO_COLOR: "1",
});

const parseCount = (text: string, label: string) => {
  const match = new RegExp(`^\\s*(\\d+)\\s+${label}$`, "mu").exec(text);

  return match?.[1] ? Number.parseInt(match[1], 10) : 0;
};

const setupPath = fileURLToPath(new URL("./setup.ts", import.meta.url));
const { shards, passthrough, hasFilter } = parseArgs(Bun.argv.slice(2));
const home = await mkdtemp(join(tmpdir(), "poppet-test-home-"));

try {
  if (shards !== null && shards > 1 && !hasFilter) {
    const startedAt = performance.now();
    const { totalFiles, buckets } = discoverShards(shards);
    const env = testEnv(home);

    if (process.env.CI) {
      process.stderr.write(`Running ${totalFiles} test files in ${buckets.length} shards.\n`);
    }

    const children = buckets.map((files) =>
      Bun.spawn(
        [
          process.execPath,
          "test",
          "--no-env-file",
          "--no-install",
          "--no-orphans",
          "--preload",
          setupPath,
          ...passthrough,
          ...files,
        ],
        {
          env,
          stdin: "ignore",
          stdout: "pipe",
          stderr: "pipe",
        },
      ),
    );

    const forward = (signal: NodeJS.Signals) => {
      for (const child of children) {
        child.kill(signal);
      }
    };

    process.once("SIGINT", () => forward("SIGINT"));
    process.once("SIGTERM", () => forward("SIGTERM"));

    const results = await Promise.all(
      children.map(async (child, index) => {
        const shard = `Test shard ${index + 1}/${children.length}`;

        const timeout = process.env.CI
          ? setTimeout(() => {
              process.stderr.write(`${shard} timed out after 5 minutes.\n`);
              child.kill("SIGKILL");
            }, 5 * 60_000)
          : undefined;

        const [stdout, stderr, exitCode] = await Promise.all([
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
          child.exited,
        ]);

        clearTimeout(timeout);

        if (process.env.CI) {
          process.stderr.write(`${shard} exited with code ${exitCode}.\n`);
        }

        return { stdout, stderr, exitCode };
      }),
    );

    let pass = 0;
    let fail = 0;
    let expects = 0;

    for (const result of results) {
      const combined = `${result.stdout}\n${result.stderr}`;
      pass += parseCount(combined, "pass");
      fail += parseCount(combined, "fail");
      expects += parseCount(combined, String.raw`expect\(\) calls`);

      if (result.exitCode !== 0) {
        if (result.stdout) {
          process.stdout.write(result.stdout);
        }

        if (result.stderr) {
          process.stderr.write(result.stderr);
        }
      }
    }

    const elapsed = ((performance.now() - startedAt) / 1000).toFixed(2);
    process.stdout.write(
      `Ran ${pass + fail} tests across ${totalFiles} files in ${buckets.length} shards (${pass} pass, ${fail} fail, ${expects} expect() calls). [${elapsed}s]\n`,
    );

    process.exitCode = results.find((result) => result.exitCode !== 0)?.exitCode ?? 0;
  } else {
    const tests = Bun.spawn(
      [
        process.execPath,
        "test",
        "--no-env-file",
        "--no-install",
        "--no-orphans",
        "--preload",
        setupPath,
        ...passthrough,
      ],
      {
        env: testEnv(home),
        stdin: "ignore",
        stdout: "inherit",
        stderr: "inherit",
      },
    );

    process.once("SIGINT", () => tests.kill("SIGINT"));
    process.once("SIGTERM", () => tests.kill("SIGTERM"));

    process.exitCode = await tests.exited;
  }
} finally {
  await rm(home, { recursive: true, force: true });
}
