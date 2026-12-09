import { dirname, join } from "node:path";

import { Option, Schema } from "effect";

// Model-checks each packages/*/specs/*.cfg against the one .tla module beside it.
// The first line of a .cfg states the expected result: "\* expect: ok" or
// "\* expect: invariant <Name>".

const launcher = "node_modules/everystate/bin/everystate.mjs";

const Result = Schema.Struct({
  status: Schema.String,
  name: Schema.optional(Schema.String),
  distinct: Schema.optional(Schema.Number),
});

const describe = (result: typeof Result.Type) =>
  result.name === undefined ? result.status : `${result.status} ${result.name}`;

for (const config of new Bun.Glob("packages/*/specs/*.cfg").scanSync(".")) {
  const directory = dirname(config);
  const [module, ...others] = new Bun.Glob("*.tla").scanSync(directory);
  const expected = /^\\\* expect: (.+)$/mu.exec(await Bun.file(config).text())?.[1]?.trim();

  if (module === undefined || others.length > 0 || expected === undefined) {
    process.stderr.write(`${config}: needs one .tla module beside it and an expect line\n`);
    process.exitCode = 1;
    continue;
  }

  const child = Bun.spawnSync(
    [process.execPath, launcher, "-json", "-config", config, join(directory, module)],
    { stdin: "ignore", stdout: "pipe", stderr: "pipe" },
  );

  const output = child.stdout.toString().trim();

  const result = Option.getOrNull(
    Schema.decodeUnknownOption(Schema.fromJsonString(Result))(output.split("\n").at(-1) ?? ""),
  );

  if (result === null) {
    process.stderr.write(`${config}: no result\n${output}\n${child.stderr.toString()}`);
    process.exitCode = 1;
  } else if (describe(result) !== expected) {
    process.stderr.write(`${config}: expected ${expected}, got ${describe(result)}\n${output}\n`);
    process.exitCode = 1;
  } else {
    process.stdout.write(`${config}: ${expected} (${result.distinct ?? 0} states)\n`);
  }
}
