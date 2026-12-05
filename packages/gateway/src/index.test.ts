import { describe, expect, test } from "bun:test";
import { copyFile, mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect } from "effect";

import type { roundTrip } from "./test/fixtures/external-gateway";

describe("@poppet/gateway", () => {
  test("when an external gateway saves settings through the package entry point, it can read them back", async () => {
    const directory = await mkdtemp(join(tmpdir(), "poppet-external-gateway-"));

    try {
      const modules = join(directory, "node_modules");
      const gateway = join(import.meta.dir, "..");
      await mkdir(join(modules, "@poppet"), { recursive: true });
      await symlink(gateway, join(modules, "@poppet/gateway"));
      await symlink(join(gateway, "node_modules/effect"), join(modules, "effect"));
      const fixture = join(directory, "external-gateway.ts");
      await copyFile(join(import.meta.dir, "test/fixtures/external-gateway.ts"), fixture);

      const external: { roundTrip: typeof roundTrip } = await import(fixture);
      const settings = JSON.stringify({ channel: "support" });
      expect(await Effect.runPromise(external.roundTrip(directory, settings))).toEqual(settings);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
