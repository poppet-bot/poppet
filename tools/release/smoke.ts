import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

const waitForPage = async (worker: Bun.Subprocess, origin: string) => {
  const deadline = Date.now() + 10_000;

  while (Date.now() < deadline && worker.exitCode === null) {
    const response = await fetch(`${origin}/chat/release-smoke`, {
      redirect: "error",
      signal: AbortSignal.timeout(1000),
    }).catch(() => null);

    if (response?.ok) {
      return response.text();
    }

    await response?.body?.cancel();
    await Bun.sleep(100);
  }

  throw new Error("The packaged worker did not serve web chat");
};

const [, , archivePath] = Bun.argv;

assert(archivePath, "Pass the packaged Poppet archive to the smoke test");

const directory = await mkdtemp("/tmp/poppet-smoke-");

try {
  const archive = new Bun.Archive(await Bun.file(archivePath).bytes());
  await archive.extract(directory);

  const executable = await lstat(join(directory, "poppet"));
  assert(
    executable.isFile() && (executable.mode & 0o100) !== 0,
    "Expected an executable poppet file",
  );
  assert((await lstat(join(directory, "LICENSE"))).isFile(), "Expected a LICENSE file");

  const data = join(directory, "data");
  const home = join(directory, "home");
  await Promise.all([mkdir(data, { mode: 0o700 }), mkdir(home, { mode: 0o700 })]);

  const options = {
    cwd: directory,
    env: { HOME: home, PATH: "/usr/bin:/bin", POPPET_DATA_DIR: data },
    stdin: "ignore",
    stdout: "inherit",
    stderr: "inherit",
  } as const;

  for (const args of [["--help"], ["--version"], ["store", "status"]]) {
    const command = Bun.spawn(["./poppet", ...args], {
      ...options,
      timeout: 10_000,
      killSignal: "SIGKILL",
    });

    assert.equal(await command.exited, 0, `poppet ${args.join(" ")} failed`);
  }

  assert((await lstat(join(data, "store", "poppet.sqlite"))).isFile(), "Expected a SQLite store");

  const hostname = "127.0.0.1";
  const reservation = Bun.serve({ hostname, port: 0, fetch: () => new Response() });
  const port = reservation.port;
  await reservation.stop(true);

  const origin = `http://${hostname}:${port}`;
  await writeFile(
    join(data, "web.json"),
    JSON.stringify({
      hostname,
      port,
      origin,
      accessKeyHash: createHash("sha256").update("release-smoke").digest("hex"),
    }),
    { mode: 0o600 },
  );

  const worker = Bun.spawn(["./poppet", "worker", "run"], options);

  try {
    const html = await waitForPage(worker, origin);

    const paths = [...html.matchAll(/(?:src|href)="(\/[^" <>]+\.(?:js|css))"/g)].flatMap(
      ([, path]) => path ?? [],
    );

    assert(
      paths.some((path) => path.endsWith(".js")),
      "Expected a JavaScript asset",
    );
    assert(
      paths.some((path) => path.endsWith(".css")),
      "Expected a stylesheet",
    );

    for (const path of paths) {
      const response = await fetch(origin + path, {
        redirect: "error",
        signal: AbortSignal.timeout(2000),
      });

      const mime = path.endsWith(".js") ? "javascript" : "css";
      assert(response.ok, `Could not load ${path}`);
      assert(
        response.headers.get("content-type")?.includes(mime),
        `Unexpected content type for ${path}`,
      );
      assert((await response.bytes()).length > 0, `Empty asset at ${path}`);
    }
  } finally {
    worker.kill("SIGTERM");
    const timeout = setTimeout(() => worker.kill("SIGKILL"), 10_000);

    try {
      await worker.exited;
    } finally {
      clearTimeout(timeout);
    }
  }
} finally {
  await rm(directory, { recursive: true, force: true });
}

process.stdout.write("Packaged CLI, store, and web chat passed.\n");
