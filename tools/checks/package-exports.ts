import { dirname, join } from "node:path";

import { Schema } from "effect";
import { parseSync } from "oxc-parser";

interface Entry {
  readonly owner: string;
  readonly path: string;
  readonly used: Set<string>;
}

const entries = new Map<string, Entry>();

const manifestSchema = Schema.Struct({
  name: Schema.String,
  exports: Schema.Record(Schema.String, Schema.String),
});

for (const manifest of new Bun.Glob("packages/*/package.json").scanSync(".")) {
  const pkg = Schema.decodeUnknownSync(manifestSchema)(await Bun.file(manifest).json());

  for (const [subpath, target] of Object.entries(pkg.exports)) {
    const specifier = subpath === "." ? pkg.name : pkg.name + subpath.slice(1);
    entries.set(specifier, {
      owner: dirname(manifest),
      path: join(dirname(manifest), target),
      used: new Set(),
    });
  }
}

for (const file of new Bun.Glob("{apps,packages,tools}/**/*.{ts,tsx}").scanSync(".")) {
  if (file.includes("/node_modules/")) {
    continue;
  }

  const source = await Bun.file(file).text();

  if (!source.includes("@poppet/")) {
    continue;
  }

  const { staticImports, staticExports, dynamicImports } = parseSync(file, source).module;

  const use = (specifier: string, name: string) => {
    const target = entries.get(specifier);

    if (target && !file.startsWith(target.owner + "/")) {
      target.used.add(name);
    }
  };

  for (const statement of staticImports) {
    for (const { importName } of statement.entries) {
      use(
        statement.moduleRequest.value,
        importName.name ?? (importName.kind === "Default" ? "default" : "*"),
      );
    }
  }

  for (const statement of staticExports) {
    for (const { moduleRequest, importName } of statement.entries) {
      if (moduleRequest) {
        use(moduleRequest.value, importName.name ?? "*");
      }
    }
  }

  for (const { moduleRequest } of dynamicImports) {
    const literal = source.slice(moduleRequest.start, moduleRequest.end);

    if (/^(["'`])@poppet\/[\w/-]+\1$/u.test(literal)) {
      use(literal.slice(1, -1), "*");
    }
  }
}

for (const [specifier, { path, used }] of entries) {
  if (["@poppet/api/client", "@poppet/api/contract", "@poppet/api/protocol"].includes(specifier)) {
    continue;
  }

  if (specifier.endsWith("/registration")) {
    used.add("default");
  }

  if (specifier === "@poppet/gateway") {
    // Documented public API for external gateways.
    used.add("loadGatewaySettings");
    used.add("saveGatewaySettings");
  }

  const source = await Bun.file(path).text();

  for (const statement of parseSync(path, source).module.staticExports) {
    for (const { exportName } of statement.entries) {
      const name = exportName.name ?? (exportName.kind === "Default" ? "default" : "export *");

      if (!used.has(name) && !used.has("*")) {
        process.stderr.write(
          `${path}: remove ${name} from ${specifier}; no other workspace imports it.\n`,
        );
        process.exitCode = 1;
      }
    }
  }
}
