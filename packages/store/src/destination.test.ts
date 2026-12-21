import { describe, expect, test } from "bun:test";

import { parseDestination } from "#src/destination";

describe("parseDestination", () => {
  test.each([
    ["discord", { adapter: "discord", conversationId: null }],
    ["discord:400", { adapter: "discord", conversationId: "400" }],
    ["telegram:-100:7", { adapter: "telegram", conversationId: "-100:7" }],
  ])("when the text is %j, splits the gateway from the conversation", (text, expected) => {
    expect(parseDestination(text)).toEqual(expected);
  });

  test.each(["", ":400", "discord:", "bad/id:400", "discord: 400"])(
    "when the text is %j, returns null",
    (text) => {
      expect(parseDestination(text)).toBeNull();
    },
  );
});
