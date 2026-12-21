import { describe, expect, test } from "bun:test";

import type { ESTree } from "@oxlint/plugins";

import { call, identifier, member, object, program, span } from "../test-nodes.ts";
import { isHandRolledAppConfig } from "./use-test-app-config.ts";

describe("isHandRolledAppConfig", () => {
  test("when Layer.succeed passes an AppConfig object literal, flags the call", () => {
    expect(
      isHandRolledAppConfig(call(member("Layer", "succeed"), identifier("AppConfig"), object())),
    ).toBe(true);
  });

  test("when Layer.succeed passes a satisfied AppConfig object literal, flags the call", () => {
    const satisfied: ESTree.TSSatisfiesExpression = {
      ...span,
      type: "TSSatisfiesExpression",
      expression: object(),
      typeAnnotation: { ...span, type: "TSAnyKeyword", parent: program },
      parent: program,
    };

    expect(
      isHandRolledAppConfig(call(member("Layer", "succeed"), identifier("AppConfig"), satisfied)),
    ).toBe(true);
  });

  test("when Layer.succeed passes a non-literal value for AppConfig, allows the call", () => {
    expect(
      isHandRolledAppConfig(
        call(member("Layer", "succeed"), identifier("AppConfig"), identifier("settings")),
      ),
    ).toBe(false);
  });

  test("when Layer.succeed provides a different service, allows the call", () => {
    expect(
      isHandRolledAppConfig(call(member("Layer", "succeed"), identifier("ChatSettings"), object())),
    ).toBe(false);
  });

  test("when Layer.effect provides AppConfig, allows the call", () => {
    expect(
      isHandRolledAppConfig(call(member("Layer", "effect"), identifier("AppConfig"), object())),
    ).toBe(false);
  });
});
