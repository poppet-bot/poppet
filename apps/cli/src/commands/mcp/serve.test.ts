import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

const root = fileURLToPath(new URL("../../../../..", import.meta.url));
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) {
    await cleanup();
  }
});

const dataDirectory = async () => {
  const directory = await mkdtemp(join(tmpdir(), "poppet-mcp-serve-"));
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  await writeFile(join(directory, "config.json"), JSON.stringify({ timeZone: "UTC" }), {
    mode: 0o600,
  });

  return directory;
};

const environment = (directory: string) => ({
  PATH: process.env.PATH ?? "",
  POPPET_DATA_DIR: directory,
});

const spawnCLI = (directory: string, args: ReadonlyArray<string>, stdin: "ignore" | "pipe") =>
  Bun.spawn([process.execPath, "apps/cli/src/main.ts", ...args], {
    cwd: root,
    env: environment(directory),
    stdin,
    stdout: "pipe",
    stderr: "pipe",
  });

const poppet = async (directory: string, ...args: ReadonlyArray<string>) => {
  const child = spawnCLI(directory, args, "ignore");

  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);

  expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" });

  return stdout;
};

const seed = async (directory: string) => {
  await poppet(directory, "lists", "add", "Shopping");
  await poppet(directory, "todo", "add", "Milk", "Eggs", "--list", "Shopping");
  await poppet(directory, "todo", "add", "Book MOT", "--due", "2020-01-31");
  await poppet(directory, "reminders", "add", "3", "--at", "2099-01-01T09:00Z");
};

const startWorker = async (directory: string) => {
  const worker = spawnCLI(directory, ["worker", "run"], "ignore");
  cleanups.push(async () => {
    worker.kill();
    await worker.exited;
  });

  const decoder = new TextDecoder();
  let log = "";

  for await (const chunk of worker.stderr) {
    log += decoder.decode(chunk, { stream: true });

    if (log.includes('msg="worker started"')) {
      return;
    }
  }

  throw new Error(log);
};

const connect = async (directory: string) => {
  const client = new Client({ name: "test", version: "1.0.0" });
  const protocolErrors: Array<Error> = [];

  client.onerror = (error) => {
    protocolErrors.push(error);
  };

  cleanups.push(() => client.close());
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: ["apps/cli/src/main.ts", "mcp", "serve"],
      cwd: root,
      env: environment(directory),
      stderr: "ignore",
    }),
  );

  return { client, protocolErrors };
};

describe("serveMCP", () => {
  test("when a client lists tools, offers only read-only list tools", async () => {
    const { client } = await connect(await dataDirectory());
    const { tools } = await client.listTools();

    expect(tools.map((tool) => tool.name).toSorted()).toEqual([
      "briefing",
      "list_lists",
      "list_reminders",
      "query_todos",
    ]);
    expect(tools.every((tool) => tool.annotations?.readOnlyHint === true)).toBe(true);
  });

  test.each([["without a worker", false] as const, ["through the worker", true] as const])(
    "when tools are called %s, returns saved lists, to-dos and reminders",
    async (_, throughWorker) => {
      const directory = await dataDirectory();
      await seed(directory);

      if (throughWorker) {
        await startWorker(directory);
      }

      const { client, protocolErrors } = await connect(directory);

      const call = async (name: string, args: Record<string, string | number> = {}) => {
        const result = await client.callTool({ name, arguments: args });
        expect(result.isError ?? false).toBe(false);

        return result.structuredContent;
      };

      const [lists, todos, reminders, briefing] = await Promise.all([
        call("list_lists"),
        call("query_todos", { list: "Shopping" }),
        call("list_reminders", { itemId: 3 }),
        call("briefing", { mode: "daily" }),
      ]);

      expect(lists).toMatchObject({ rows: [{ name: "Inbox" }, { name: "Shopping" }], next: null });
      expect(todos).toMatchObject({ rows: [{ title: "Milk" }, { title: "Eggs" }] });
      expect(reminders).toMatchObject({
        rows: [{ itemId: 3, at: Date.parse("2099-01-01T09:00Z"), state: "pending" }],
      });
      expect(briefing).toMatchObject({
        rows: [{ title: "Book MOT", section: "overdue" }],
        timeZone: "UTC",
      });
      expect(protocolErrors).toEqual([]);
    },
  );

  test("when more than one page matches, continues from the returned cursor", async () => {
    const directory = await dataDirectory();
    const titles = Array.from({ length: 26 }, (_, index) => `Item ${index + 1}`);
    await poppet(directory, "todo", "add", ...titles.slice(0, 25));
    await poppet(directory, "todo", "add", ...titles.slice(25));

    const { client } = await connect(directory);
    const first = await client.callTool({ name: "query_todos", arguments: {} });
    expect(first.structuredContent).toMatchObject({ next: 25 });

    const second = await client.callTool({ name: "query_todos", arguments: { after: 25 } });
    expect(second.structuredContent).toMatchObject({ rows: [{ title: "Item 26" }], next: null });
  });

  test("when an argument is unknown, rejects the call instead of ignoring the filter", async () => {
    const { client } = await connect(await dataDirectory());

    const result = await client.callTool({
      name: "query_todos",
      arguments: { listName: "Shopping" },
    });

    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain("listName");
  });

  test("when storage fails, returns a tool error, keeps stdout to protocol messages and exits with its client", async () => {
    const directory = await dataDirectory();
    await writeFile(join(directory, "store"), "not a directory");

    const server = spawnCLI(directory, ["mcp", "serve"], "pipe");
    cleanups.push(async () => {
      server.kill();
      await server.exited;
    });

    const send = async (message: object) => {
      await server.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
    };

    await send({
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "test", version: "1.0.0" },
      },
    });
    await send({ method: "notifications/initialized" });
    await send({ id: 2, method: "tools/call", params: { name: "list_lists", arguments: {} } });
    await server.stdin!.flush();

    const decoder = new TextDecoder();
    let stdout = "";

    for await (const chunk of server.stdout) {
      stdout += decoder.decode(chunk, { stream: true });

      if (stdout.includes('"id":2')) {
        await server.stdin!.end();
      }
    }

    const messages = stdout
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));

    expect(messages).toMatchObject([
      { jsonrpc: "2.0", id: 1, result: { serverInfo: { name: "poppet" } } },
      { jsonrpc: "2.0", id: 2, result: { isError: true } },
    ]);
    expect(await server.exited).toBe(0);
  });
});
