import { describe, expect, test } from "bun:test";

import { parseDuration } from "#src/duration";

describe("parseDuration", () => {
  test.each([
    ["30s", 30_000],
    ["10m", 600_000],
    ["2h", 7_200_000],
    ["1d", 86_400_000],
  ])("when the text is %j, returns %i milliseconds", (text, expected) => {
    expect(parseDuration(text)).toBe(expected);
  });

  test.each(["", "0m", "1.5h", "-1d", "10", "1w", "1h30m", " 1h"])(
    "when the text is %j, returns null",
    (text) => {
      expect(parseDuration(text)).toBeNull();
    },
  );
});
