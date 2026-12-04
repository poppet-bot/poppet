import { describe, expect, test } from "bun:test";

import {
  launchMascotExpressions,
  mascotWidth,
  pickMascotExpression,
  renderMascotRows,
} from "#src/commands/chat/mascot";
import type { MascotExpression } from "#src/commands/chat/mascot";

const allExpressions: ReadonlyArray<MascotExpression> = [...launchMascotExpressions, "oops"];

describe("pickMascotExpression", () => {
  test("when picking across the random range, covers every launch expression and excludes oops", () => {
    const picked = launchMascotExpressions.map((_, index) =>
      pickMascotExpression(() => (index + 0.5) / launchMascotExpressions.length),
    );

    expect(picked).toEqual([...launchMascotExpressions]);
    expect(picked).not.toContain("oops");
    expect(pickMascotExpression(() => 1)).toBe("focused");
    expect(pickMascotExpression(() => -0.5)).toBe("friendly");
  });
});

describe("renderMascotRows", () => {
  test("when rendered for each expression, produces distinct 8-row banners of fixed width with hex colours", () => {
    const rendered = new Set<string>();

    for (const expression of allExpressions) {
      const rows = renderMascotRows(expression);
      expect(rows).toHaveLength(8);
      expect(
        rows.every(
          (spans) => Bun.stringWidth(spans.map((span) => span.text).join("")) === mascotWidth,
        ),
      ).toBe(true);
      expect(rows.some((spans) => spans.some((span) => /^#[0-9a-f]{6}$/.test(span.fg ?? "")))).toBe(
        true,
      );
      rendered.add(JSON.stringify(rows));
    }

    expect(rendered.size).toBe(allExpressions.length);
  });
});
