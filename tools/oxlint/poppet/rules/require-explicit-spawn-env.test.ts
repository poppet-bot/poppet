import { describe, expect, test } from "bun:test";

import { call, identifier, member, object, property, spread } from "../test-nodes.ts";
import { inheritsParentEnvironment } from "./require-explicit-spawn-env.ts";

describe("inheritsParentEnvironment", () => {
  test("when spawn omits env, reports the call", () => {
    expect(
      inheritsParentEnvironment(
        call(
          member("Bun", "spawn"),
          identifier("command"),
          object(property("stdout", identifier("ignore"))),
        ),
      ),
    ).toBe(true);
  });

  test("when env spreads process.env, reports the call", () => {
    expect(
      inheritsParentEnvironment(
        call(
          member("Bun", "spawn"),
          identifier("command"),
          object(property("env", object(spread(member("process", "env"))))),
        ),
      ),
    ).toBe(true);
  });

  test("when env is an allowlist call, accepts the call", () => {
    expect(
      inheritsParentEnvironment(
        call(
          identifier("spawn"),
          identifier("file"),
          identifier("args"),
          object(property("env", call(identifier("childEnvironment")))),
        ),
      ),
    ).toBe(false);
  });
});
