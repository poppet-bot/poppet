import { dirname, posix } from "node:path";

import { Schema } from "effect";

export const typecheckConfigs = [
  { name: "typecheck:workspace", config: "tsconfig.typecheck.json" },
  { name: "typecheck:web", config: "apps/web/tsconfig.json" },
] as const;

const ignoredGlobs = [new Bun.Glob("tools/oxlint/anti-slop/**")];

const tsconfigSchema = Schema.Struct({
  include: Schema.optional(Schema.Array(Schema.String)),
  exclude: Schema.optional(Schema.Array(Schema.String)),
});

interface ConfigMatcher {
  readonly include: ReadonlyArray<Bun.Glob>;
  readonly exclude: ReadonlyArray<Bun.Glob>;
}

const resolvePattern = (dir: string, pattern: string) =>
  dir === "." ? pattern : posix.join(dir, pattern);

const loadConfigMatcher = async (configPath: string): Promise<ConfigMatcher> => {
  const dir = dirname(configPath);
  const parsed = Schema.decodeUnknownSync(tsconfigSchema)(await Bun.file(configPath).json());

  return {
    include: (parsed.include ?? []).map((pattern) => new Bun.Glob(resolvePattern(dir, pattern))),
    exclude: (parsed.exclude ?? []).map((pattern) => new Bun.Glob(resolvePattern(dir, pattern))),
  };
};

const isCoveredBy = (file: string, matcher: ConfigMatcher) =>
  matcher.include.some((glob) => glob.match(file)) &&
  !matcher.exclude.some((glob) => glob.match(file));

const isIgnored = (file: string) =>
  file.split("/").some((segment) => segment.startsWith(".")) ||
  ignoredGlobs.some((glob) => glob.match(file));

const listTrackedTypeScriptFiles = (): ReadonlyArray<string> => {
  const result = Bun.spawnSync(["git", "ls-files", "-z", "--", "*.ts", "*.tsx"], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });

  if (result.exitCode !== 0) {
    const detail = new TextDecoder().decode(result.stderr).trim();
    throw new Error(`git ls-files failed (${result.exitCode}): ${detail}`);
  }

  return new TextDecoder()
    .decode(result.stdout)
    .split("\0")
    .filter((file) => file.length > 0);
};

if (import.meta.main) {
  const matchers = await Promise.all(
    typecheckConfigs.map(({ config }) => loadConfigMatcher(config)),
  );

  const tracked = listTrackedTypeScriptFiles();

  for (const file of tracked) {
    if (isIgnored(file)) {
      continue;
    }

    if (!matchers.some((matcher) => isCoveredBy(file, matcher))) {
      process.stderr.write(
        `${file}: not covered by any typecheck tsconfig (${typecheckConfigs.map(({ config }) => config).join(", ")}).\n`,
      );
      process.exitCode = 1;
    }
  }
}
