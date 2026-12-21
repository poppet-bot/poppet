import { describe, expect, test } from "bun:test";

import type { ESTree } from "@oxlint/plugins";

import { call, identifier, literal, member, program, span } from "../test-nodes.ts";
import { copiesProcessOutputIntoText } from "./use-quoted-process-detail.ts";

const template = (expression: ESTree.Expression): ESTree.TemplateLiteral => ({
  ...span,
  type: "TemplateLiteral",
  quasis: [],
  expressions: [expression],
  parent: program,
});

describe("copiesProcessOutputIntoText", () => {
  test("when a template interpolates stderr, reports it", () => {
    expect(copiesProcessOutputIntoText(template(member("stderr", "trim")))).toBe(true);
  });

  test("when replaceAll inserts a redaction marker, reports it", () => {
    expect(
      copiesProcessOutputIntoText(
        call(member("line", "replaceAll"), identifier("token"), literal("[redacted]")),
      ),
    ).toBe(true);
  });

  test("when a template calls quotedProcessDetail, accepts it", () => {
    expect(
      copiesProcessOutputIntoText(
        template(
          call(identifier("quotedProcessDetail"), identifier("stderr"), identifier("secrets")),
        ),
      ),
    ).toBe(false);
  });
});
