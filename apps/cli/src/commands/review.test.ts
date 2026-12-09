import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";

import { ConfigProvider, Console, Effect } from "effect";

import { makeCLI } from "#src/cli";
import { geminiReviewer, jevReviewer } from "#src/command-review";
import { providers } from "#src/providers";

const invoke = async (args: ReadonlyArray<string>, environment: Record<string, string>) => {
  let stdout = "";
  const errors: Array<string> = [];

  const output: Console.Console = {
    ...console,
    log: (...values) => {
      stdout += `${values.join(" ")}\n`;
    },
    error: (...values) => errors.push(stripVTControlCharacters(values.join(" "))),
  };

  const run = makeCLI(providers);

  const exitCode = await Effect.runPromise(
    run(args).pipe(
      Effect.provideService(Console.Console, output),
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromEnv({ env: environment, preserveEmptyStrings: true }),
      ),
      Effect.match({
        onSuccess: () => 0,
        onFailure: (error) => {
          errors.push(error.message);

          return 1;
        },
      }),
    ),
  );

  return { stdout, stderr: errors.join("\n"), exitCode };
};

describe("reviewCommand", () => {
  test("when switching between jev and model, updates config.json and reports status without exposing secrets", async () => {
    const directory = await mkdtemp(join(tmpdir(), "poppet-review-cli-"));

    try {
      const env = { POPPET_DATA_DIR: directory };

      const initial = await invoke(["review", "status", "--json"], env);
      expect(initial.exitCode).toBe(0);
      expect(JSON.parse(initial.stdout)).toEqual({
        provider: "model",
        jev: { model: "jev-latest", connected: false, source: null },
        gemini: { model: "gemini-decision-1", connected: false, source: null },
      });

      const invalidEnvKey = await invoke(["review", "use", "jev"], {
        ...env,
        [jevReviewer.apiKeyEnv]: "bad key with spaces",
      });

      expect(invalidEnvKey.exitCode).toBe(1);
      await expect(readFile(join(directory, "config.json"), "utf8")).rejects.toThrow();

      const useJev = await invoke(["review", "use", "jev", "--model", "jev-1.14.0"], env);
      expect(useJev.exitCode).toBe(0);
      expect(useJev.stdout).toContain("Bash command review set to jev (jev-1.14.0).");
      expect(useJev.stdout).toContain("No Jev API key is configured yet.");

      const savedConfig = JSON.parse(await readFile(join(directory, "config.json"), "utf8"));
      expect(savedConfig.commandReview).toEqual({
        provider: "jev",
        jev: { model: "jev-1.14.0" },
      });

      const withEnvKey = await invoke(["review", "status", "--json"], {
        ...env,
        [jevReviewer.apiKeyEnv]: "jv_secret_value",
      });

      expect(withEnvKey.exitCode).toBe(0);
      expect(withEnvKey.stdout).not.toContain("jv_secret_value");
      expect(JSON.parse(withEnvKey.stdout)).toEqual({
        provider: "jev",
        jev: { model: "jev-1.14.0", connected: true, source: "environment" },
        gemini: { model: "gemini-decision-1", connected: false, source: null },
      });

      const useGemini = await invoke(
        ["review", "use", "gemini", "--model", "gemini-decision-1"],
        env,
      );

      expect(useGemini.exitCode).toBe(0);
      expect(useGemini.stdout).toContain("Bash command review set to gemini (gemini-decision-1).");
      expect(useGemini.stdout).toContain("No Gemini API key is configured yet.");

      const withGeminiEnvKey = await invoke(["review", "status", "--json"], {
        ...env,
        [geminiReviewer.apiKeyEnv]: "AIza_secret_value",
      });

      expect(withGeminiEnvKey.exitCode).toBe(0);
      expect(withGeminiEnvKey.stdout).not.toContain("AIza_secret_value");
      expect(JSON.parse(withGeminiEnvKey.stdout)).toEqual({
        provider: "gemini",
        jev: { model: "jev-1.14.0", connected: false, source: null },
        gemini: { model: "gemini-decision-1", connected: true, source: "environment" },
      });

      const badFlag = await invoke(["review", "use", "model", "--model", "jev-1.14.0"], env);
      expect(badFlag.exitCode).toBe(1);
      expect(badFlag.stderr).toContain("--model applies only when selecting jev or gemini.");

      const useModel = await invoke(["review", "use", "model"], env);
      expect(useModel.exitCode).toBe(0);
      expect(useModel.stdout).toContain("Bash command review set to model.");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("when managing a stored Jev API key, reports stored status and removes it on logout", async () => {
    const directory = await mkdtemp(join(tmpdir(), "poppet-review-jev-key-"));

    try {
      await mkdir(join(directory, "auth"), { mode: 0o700 });
      await writeFile(
        join(directory, "auth", "jev.json"),
        JSON.stringify({ version: 1, provider: "jev", key: "jv_stored_secret" }),
        { mode: 0o600 },
      );

      const env = { POPPET_DATA_DIR: directory };

      const before = await invoke(["review", "jev", "status", "--json"], env);
      expect(before.exitCode).toBe(0);
      expect(before.stdout).not.toContain("jv_stored_secret");
      expect(JSON.parse(before.stdout)).toEqual({
        provider: "jev",
        connected: true,
        source: "stored",
      });

      const logout = await invoke(["review", "jev", "logout"], env);
      expect(logout.exitCode).toBe(0);
      expect(logout.stdout).toContain("Saved jev API key removed.");

      const after = await invoke(["review", "jev", "status", "--json"], env);
      expect(after.exitCode).toBe(0);
      expect(JSON.parse(after.stdout)).toEqual({
        provider: "jev",
        connected: false,
        source: null,
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
