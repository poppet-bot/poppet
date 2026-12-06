import { describe, expect, test } from "bun:test";

import { fixedTestWaits } from "./no-fixed-test-wait.ts";

const waits = (source: string) =>
  fixedTestWaits("fixture.test.ts", source).map(({ start, end }) => source.slice(start, end));

describe("fixedTestWaits", () => {
  test("when tests await a timer through local wrappers, reports the waits at their call sites", () => {
    expect(
      waits(`
      import { setTimeout as delay } from "node:timers/promises";
      await delay(5);
      const pause = (ms) => Effect.promise(() => new Promise((done) => { setTimeout(done, ms); }));
      const settle = pause(50);
      function* check() { yield* settle; yield* pause(10); }
      await Effect.runPromise(Effect.sleep("20 millis"));
    `),
    ).toEqual([
      "await delay(5)",
      "yield* settle",
      "yield* pause(10)",
      'await Effect.runPromise(Effect.sleep("20 millis"))',
    ]);
  });

  test("when a subprocess script contains a fixed wait, points to the awaited expression inside it", () => {
    const script =
      'Bun.spawn([process.execPath, "--eval", `\n// await Bun.sleep(1);\nawait Bun.sleep(50);\n`]);';

    expect(waits(script)).toEqual(["await Bun.sleep(50)"]);
  });

  test("when timers bound a race or recheck a predicate, allows them", () => {
    expect(
      waits(`
      await Promise.race([finished, Bun.sleep(1000)]);
      for (let tries = 0; tries < 10; tries++) {
        if (ready()) break;
        await Bun.sleep(5);
      }
    `),
    ).toEqual([]);
  });
});
