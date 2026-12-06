import { resolve } from "node:path";

import { captureStreamFixture } from "#src/test/fixtures/recording";

const usage =
  "Usage: OPENAI_API_KEY=... bun packages/provider-openai/scripts/capture-fixture.ts --protocol <responses|chat-completions> --model <id> --out <path> [--base-url <url>]\n";

const flag = (name: string): string | undefined => {
  const index = Bun.argv.indexOf(name);

  return index === -1 ? undefined : Bun.argv[index + 1];
};

const protocol = flag("--protocol");
const model = flag("--model");
const out = flag("--out");
const baseUrl = flag("--base-url") ?? "https://api.openai.com/v1";
const apiKey = process.env.OPENAI_API_KEY;

if ((protocol !== "responses" && protocol !== "chat-completions") || !model || !out || !apiKey) {
  process.stderr.write(usage);
  process.exit(1);
}

const { summary } = await captureStreamFixture({
  protocol,
  baseUrl,
  apiKey,
  model,
  outputPath: resolve(out),
});

process.stdout.write(`${summary}\n`);
