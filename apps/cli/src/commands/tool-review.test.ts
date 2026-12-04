import { describe, expect, test } from "bun:test";

import { renderReviewedCall } from "#src/commands/tool-review";

describe("renderReviewedCall", () => {
  test("when review metadata contains control or bidi characters, escapes reviewer and reason", () => {
    const rendered = renderReviewedCall({
      runId: "run-1",
      name: "bash",
      arguments: '{"command":"pwd"}',
      status: "completed",
      failureReason: null,
      review: {
        decision: "allow",
        reviewer: "jev:\u001b[31mmodel\u202e",
        reason: "ok\u001b[0m",
      },
    }).join("\n");

    expect(rendered).not.toContain("\u001b");
    expect(rendered).not.toContain("\u202e");
    expect(rendered).toContain("Reviewer");
    expect(rendered).toContain(String.raw`\u001b[31mmodel\u202e`);
  });
});
