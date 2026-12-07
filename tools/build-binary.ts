import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const mcpDirectory = fileURLToPath(new URL("../packages/mcp/", import.meta.url));
const re2Entry = Bun.resolveSync("re2-wasm", mcpDirectory);
const re2Wasm = resolve(dirname(re2Entry), "../wasm/re2.wasm");
const version = process.env.POPPET_VERSION?.trim().replace(/^v/u, "") || "0.0.0-dev";
const define: Record<string, string> = {};

define["process.env.POPPET_VERSION"] = JSON.stringify(version);

if (process.platform === "linux") {
  const report = process.report.getReport();

  const glibc =
    "header" in report &&
    report.header instanceof Object &&
    Object.hasOwn(report.header, "glibcVersionRuntime");

  define["process.env.OPENTUI_LIBC"] = JSON.stringify(glibc ? "glibc" : "musl");
}

const outfile = "./dist/poppet";

await Bun.build({
  entrypoints: ["./apps/cli/src/main.ts"],
  define,
  compile: {
    outfile,
    assets: ["./apps/web/dist", re2Wasm],
    autoloadDotenv: false,
    autoloadBunfig: false,
  },
});

process.stdout.write(`Built ${outfile}\n`);
