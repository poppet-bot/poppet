import { typecheckConfigs } from "./typecheck-coverage.ts";

interface Task {
  readonly name: string;
  readonly command: ReadonlyArray<string>;
}

interface TaskResult {
  readonly name: string;
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly elapsedMs: number;
}

const active = new Set<Bun.Subprocess>();

const forward = (signal: NodeJS.Signals) => {
  for (const child of active) {
    child.kill(signal);
  }
};

process.once("SIGINT", () => forward("SIGINT"));

process.once("SIGTERM", () => forward("SIGTERM"));

const runTask = async (task: Task): Promise<TaskResult> => {
  const startedAt = performance.now();

  const child = Bun.spawn([...task.command], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });

  active.add(child);

  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);

    return {
      name: task.name,
      exitCode,
      stdout,
      stderr,
      elapsedMs: performance.now() - startedAt,
    };
  } finally {
    active.delete(child);
  }
};

const report = (results: ReadonlyArray<TaskResult>) => {
  let failed = false;

  for (const result of results) {
    const seconds = (result.elapsedMs / 1000).toFixed(2);
    const status = result.exitCode === 0 ? "pass" : "fail";
    process.stdout.write(`[${status}] ${result.name} (${seconds}s)\n`);

    if (result.exitCode !== 0) {
      failed = true;

      if (result.stdout) {
        process.stdout.write(result.stdout);
      }

      if (result.stderr) {
        process.stderr.write(result.stderr);
      }
    }
  }

  return failed ? 1 : 0;
};

const lintTasks: ReadonlyArray<Task> = [
  { name: "oxlint", command: ["oxlint", "--deny-warnings", "."] },
  { name: "doc-paths", command: [process.execPath, "tools/checks/doc-paths.ts"] },
  { name: "package-exports", command: [process.execPath, "tools/checks/package-exports.ts"] },
  { name: "typecheck-coverage", command: [process.execPath, "tools/checks/typecheck-coverage.ts"] },
];

const typecheckTasks: ReadonlyArray<Task> = typecheckConfigs.map(({ name, config }) => ({
  name,
  command: ["effect-tsgo", "tsc", "-p", config],
}));

const staticTasks: ReadonlyArray<Task> = [
  { name: "format:check", command: ["oxfmt", "--check", "."] },
  ...lintTasks,
  ...typecheckTasks,
];

const mode = Bun.argv[2];

if (mode === "lint") {
  process.exitCode = report(await Promise.all(lintTasks.map(runTask)));
} else if (mode === "typecheck") {
  process.exitCode = report(await Promise.all(typecheckTasks.map(runTask)));
} else if (mode === "static") {
  const startedAt = performance.now();
  const exitCode = report(await Promise.all(staticTasks.map(runTask)));
  const totalSeconds = ((performance.now() - startedAt) / 1000).toFixed(2);
  process.stdout.write(`static check finished in ${totalSeconds}s\n`);
  process.exitCode = exitCode;
} else if (mode === "check") {
  const startedAt = performance.now();

  const staticRuns = Promise.all(staticTasks.map(runTask));

  const webBuildAndTests = (async (): Promise<ReadonlyArray<TaskResult>> => {
    const webBuild = await runTask({
      name: "build:web",
      command: [process.execPath, "run", "build:web"],
    });

    if (webBuild.exitCode !== 0) {
      return [webBuild];
    }

    const tests = await runTask({
      name: "test",
      command: [
        process.execPath,
        "--no-env-file",
        "tools/testing/run.ts",
        "--shards",
        "--max-concurrency=3",
      ],
    });

    return [webBuild, tests];
  })();

  const [staticResults, testResults] = await Promise.all([staticRuns, webBuildAndTests]);
  const all = [...staticResults, ...testResults];
  const exitCode = report(all);
  const testSummary = testResults.find((result) => result.name === "test")?.stdout.trim();

  if (exitCode === 0 && testSummary) {
    process.stdout.write(`${testSummary}\n`);
  }

  const totalSeconds = ((performance.now() - startedAt) / 1000).toFixed(2);
  process.stdout.write(`check finished in ${totalSeconds}s\n`);
  process.exitCode = exitCode;
} else {
  process.stderr.write("Usage: bun tools/checks/run.ts <lint|typecheck|static|check>\n");
  process.exitCode = 1;
}

export {};
