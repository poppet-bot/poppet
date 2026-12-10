import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ApiKeyStore, ApiKeyStoreLive } from "@poppet/credentials";
import { ProviderEnvironment } from "@poppet/provider";
import { ConfigProvider, Effect, Layer, Redacted, Schema } from "effect";

import { makeSecretStoreLive, SecretStore } from "#src/service";

const Call = Schema.fromJsonString(
  Schema.Struct({ args: Schema.Array(Schema.String), token: Schema.NullOr(Schema.String) }),
);

const fakeOp = join(import.meta.dir, "test", "fake-op.ts");
const environment = "6ijsqfxvdxlwjcpsx7yrzs3tka";
const token = "ops_test_service_account_token";
const directories: Array<string> = [];

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

const harness = async (options: {
  readonly secrets?: unknown;
  readonly scenario?: {
    readonly stdout?: string;
    readonly stderr?: string;
    readonly code?: number;
  };
  readonly saveToken?: boolean;
  readonly cacheSeconds?: number;
}) => {
  const directory = await mkdtemp(join(tmpdir(), "poppet-secrets-"));
  directories.push(directory);
  const scenario = join(directory, "scenario.json");
  await writeFile(scenario, JSON.stringify(options.scenario ?? {}));

  const config = ConfigProvider.fromUnknown({
    secrets: options.secrets === undefined ? undefined : JSON.stringify(options.secrets),
    timeouts: { secretsCacheSeconds: options.cacheSeconds ?? 300 },
  });

  const keys = ApiKeyStoreLive.pipe(
    Layer.provide(
      Layer.succeed(ProviderEnvironment, { applicationName: "Test", dataDirectory: directory }),
    ),
  );

  const layer = makeSecretStoreLive((executable) => [
    process.execPath,
    fakeOp,
    scenario,
    executable,
  ]).pipe(
    Layer.provideMerge(keys),
    Layer.provide(Layer.succeed(ConfigProvider.ConfigProvider, config)),
  );

  const run = <A, E>(operation: (store: SecretStore["Service"]) => Effect.Effect<A, E>) =>
    Effect.runPromise(
      Effect.gen(function* () {
        if (options.saveToken ?? true) {
          yield* ApiKeyStore.use((store) => store.write("onepassword", Redacted.make(token)));
        }

        const store = yield* SecretStore;

        return yield* operation(store);
      }).pipe(Effect.provide(layer), Effect.provideService(ConfigProvider.ConfigProvider, config)),
    );

  const calls = async () =>
    (await readFile(`${scenario}.calls`, "utf8").catch(() => ""))
      .split("\n")
      .filter((line) => line !== "")
      .map((line) => Schema.decodeUnknownSync(Call)(line));

  return { run, calls };
};

const listed = JSON.stringify([
  { name: "GITHUB_TOKEN", value: "ghp_value", concealed: true },
  { name: "EMPTY", value: "", concealed: true },
  { name: "UNLISTED", value: "other", concealed: false },
]);

const secrets = { onePassword: { environment }, names: ["GITHUB_TOKEN", "EMPTY", "ABSENT"] };

describe("makeSecretStoreLive", () => {
  test("when an allowed name holds a value, read returns it and op gets the token only through its environment", async () => {
    const { run, calls } = await harness({ secrets, scenario: { stdout: listed } });

    const value = await run((store) => store.read("GITHUB_TOKEN"));

    expect(Redacted.value(value)).toBe("ghp_value");
    expect(await calls()).toEqual([
      {
        args: ["op", "environment", "secret", "list", environment, "--reveal", "--format", "json"],
        token,
      },
    ]);
  });

  test("when secrets.bash lists names, only those marked scheduled are available to scheduled runs", async () => {
    const { run } = await harness({
      secrets: { ...secrets, bash: { GITHUB_TOKEN: { scheduled: true }, EMPTY: {} } },
    });

    expect(await run((store) => Effect.succeed(store.bash))).toEqual([
      { name: "GITHUB_TOKEN", scheduled: true },
      { name: "EMPTY", scheduled: false },
    ]);
  });

  test("when reads repeat within the cache time, op runs once", async () => {
    const { run, calls } = await harness({ secrets, scenario: { stdout: listed } });

    await run((store) =>
      Effect.all([store.read("GITHUB_TOKEN"), store.read("GITHUB_TOKEN")], {
        concurrency: "unbounded",
      }),
    );

    expect(await calls()).toHaveLength(1);
  });

  test.each([
    ["UNLISTED", "UNLISTED is not listed in secrets.names."],
    ["EMPTY", "EMPTY is missing or empty in the 1Password Environment."],
    ["ABSENT", "ABSENT is missing or empty in the 1Password Environment."],
  ])("when reading %s, read fails with %s", async (name, message) => {
    const { run } = await harness({ secrets, scenario: { stdout: listed } });

    await expect(run((store) => store.read(name))).rejects.toMatchObject({ message });
  });

  test("when secrets.apiKeys or secrets.gatewayTokens maps an entry, it reads that secret and null for unmapped entries", async () => {
    const { run } = await harness({
      secrets: {
        ...secrets,
        apiKeys: { openrouter: "GITHUB_TOKEN", jev: "ABSENT" },
        gatewayTokens: { "slack-app": "GITHUB_TOKEN" },
      },
      scenario: { stdout: listed },
    });

    const values = await run((store) =>
      Effect.all([
        store.readApiKey("openrouter"),
        store.readApiKey("gemini"),
        store.readGatewayToken("slack-app"),
        store.readGatewayToken("slack"),
      ]),
    );

    expect(values.map((value) => (value === null ? null : Redacted.value(value)))).toEqual([
      "ghp_value",
      null,
      "ghp_value",
      null,
    ]);
    await expect(run((store) => store.readApiKey("jev"))).rejects.toMatchObject({
      message: "ABSENT is missing or empty in the 1Password Environment.",
    });
  });

  test("when op fails, the error quotes its first stderr line with the token redacted and the failure is not cached", async () => {
    const { run, calls } = await harness({
      secrets,
      scenario: { stderr: `\n[ERROR] invalid token ${token}\nmore detail\n`, code: 1 },
    });

    const read = run((store) =>
      store.read("GITHUB_TOKEN").pipe(Effect.flip, Effect.andThen(store.read("GITHUB_TOKEN"))),
    );

    await expect(read).rejects.toMatchObject({
      message:
        "The 1Password CLI could not read the Environment (exit 1): [ERROR] invalid token [REDACTED]",
    });
    expect(await calls()).toHaveLength(2);
  });

  test("when op prints output that is not a list of secrets, read fails without values", async () => {
    const { run } = await harness({ secrets, scenario: { stdout: "GITHUB_TOKEN=ghp_value\n" } });

    await expect(run((store) => store.read("GITHUB_TOKEN"))).rejects.toMatchObject({
      message: "The 1Password CLI returned output Poppet does not understand. Update op.",
    });
  });

  test("when no token is saved, read fails without running op", async () => {
    const { run, calls } = await harness({ secrets, saveToken: false });

    await expect(run((store) => store.read("GITHUB_TOKEN"))).rejects.toMatchObject({
      message:
        "No 1Password service account token. Run poppet secrets login or set POPPET_OP_SERVICE_ACCOUNT_TOKEN.",
    });
    expect(await calls()).toEqual([]);
  });

  test("when secrets are not configured, names is empty and read fails", async () => {
    const { run } = await harness({});

    expect(await run((store) => Effect.succeed(store.names))).toEqual([]);
    await expect(run((store) => store.read("GITHUB_TOKEN"))).rejects.toMatchObject({
      message: "Secrets are not configured. Add a secrets section to config.json.",
    });
  });

  test.each([
    ["an Environment name instead of an ID", { onePassword: { environment: "Poppet" }, names: [] }],
    ["a duplicate name", { onePassword: { environment }, names: ["A", "A"] }],
    ["a name that is not a variable name", { onePassword: { environment }, names: ["A-B"] }],
    ["a relative executable", { onePassword: { environment, executable: "op" }, names: [] }],
    [
      "an API key mapped to an unlisted name",
      { onePassword: { environment }, names: ["A"], apiKeys: { openrouter: "B" } },
    ],
    [
      "a Bash secret that is not in names",
      { onePassword: { environment }, names: ["A"], bash: { B: { scheduled: true } } },
    ],
    [
      "a gateway token mapped to an unlisted name",
      { onePassword: { environment }, names: ["A"], gatewayTokens: { discord: "B" } },
    ],
    [
      "the 1Password token mapped to a secret",
      { onePassword: { environment }, names: ["A"], apiKeys: { onepassword: "A" } },
    ],
  ])("when the secrets section has %s, the layer fails", async (_, invalid) => {
    const { run } = await harness({ secrets: invalid });

    await expect(run((store) => Effect.succeed(store.names))).rejects.toThrow(
      /Invalid secrets in config.json/,
    );
  });
});
