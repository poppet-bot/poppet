// Stands in for the 1Password CLI. The first argument names a JSON scenario
// file holding { stdout, stderr, code }. Each call is appended to <scenario>.calls.
import { appendFileSync, readFileSync } from "node:fs";

import { Schema } from "effect";

const Scenario = Schema.fromJsonString(
  Schema.Struct({
    stdout: Schema.optionalKey(Schema.String),
    stderr: Schema.optionalKey(Schema.String),
    code: Schema.optionalKey(Schema.Int),
  }),
);

const [scenarioPath = "", ...args] = process.argv.slice(2);
const scenario = Schema.decodeUnknownSync(Scenario)(readFileSync(scenarioPath, "utf8"));

appendFileSync(
  `${scenarioPath}.calls`,
  `${JSON.stringify({ args, token: process.env.OP_SERVICE_ACCOUNT_TOKEN ?? null })}\n`,
);

process.stdout.write(scenario.stdout ?? "");

process.stderr.write(scenario.stderr ?? "");

process.exit(scenario.code ?? 0);
