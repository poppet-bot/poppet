import { existsSync } from "node:fs";
import { dirname, join } from "node:path";

const check = (document: string, path: string) => {
  if (!existsSync(path)) {
    process.stderr.write(`${document}: update the missing source path ${path}\n`);
    process.exitCode = 1;
  }
};

for (const document of ["README.md", ...new Bun.Glob("docs/**/*.md").scanSync(".")]) {
  const markdown = await Bun.file(document).text();

  for (const [, path] of markdown.matchAll(
    /`((?:apps|packages|tools|docs)\/[\w./-]+|[\w-]+\/src\/[\w./-]*)`/gu,
  )) {
    if (path && path !== "apps/web/.generated") {
      check(document, /^[\w-]+\/src\//u.test(path) ? join("packages", path) : path);
    }
  }

  for (const [, path] of markdown.matchAll(/\]\(((?![\w+.-]+:)[^#)\s]+)(?:#[^)]*)?\)/gu)) {
    if (path) {
      check(document, join(dirname(document), path));
    }
  }

  if (document === "docs/development.md") {
    const tree = markdown.split("```text\n")[1]?.split("\n```")[0] ?? "";
    const parents: Array<string> = [];

    for (const line of tree.split("\n")) {
      const entry = /^( *)(\S+)/u.exec(line);

      if (entry?.[1] !== undefined && entry[2]) {
        parents.length = entry[1].length / 2;
        parents.push(entry[2]);
        check(document, join(...parents));
      }
    }
  }
}
