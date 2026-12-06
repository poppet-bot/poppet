import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const mcpDirectory = fileURLToPath(new URL("../packages/mcp/", import.meta.url));
const re2Entry = Bun.resolveSync("re2-wasm", mcpDirectory);
const re2Wasm = resolve(dirname(re2Entry), "../wasm/re2.wasm");
const define: Record<string, string> = {};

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
