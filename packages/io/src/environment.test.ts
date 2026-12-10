import { describe, expect, test } from "bun:test";

import { childEnvironment } from "#src/environment";

describe("childEnvironment", () => {
  test("when the parent environment holds other variables, copies only the named ones", () => {
    const previousProbe = process.env.POPPET_CHILD_ENV_PROBE;
    const previousPath = process.env.PATH;

    process.env.POPPET_CHILD_ENV_PROBE = "secret";
    process.env.PATH = "/usr/bin";

    try {
      const environment = childEnvironment(["PATH", "HOME"], { LC_ALL: "C" });

      expect(environment.PATH).toBe("/usr/bin");
      expect(environment.LC_ALL).toBe("C");
      expect(environment.POPPET_CHILD_ENV_PROBE).toBeUndefined();
      expect("POPPET_CHILD_ENV_PROBE" in environment).toBe(false);
    } finally {
      restore("POPPET_CHILD_ENV_PROBE", previousProbe);
      restore("PATH", previousPath);
    }
  });
});

const restore = (name: string, value: string | undefined) => {
  if (value === undefined) {
    delete process.env[name];
  } else {
    process.env[name] = value;
  }
};
