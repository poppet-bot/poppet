import { describe, expect, test } from "bun:test";

import { interpretNoulReview } from "#src/approvals/noul-review";
import type { commandReviewQuestions } from "#src/approvals/noul-review";

type Scores = Partial<Record<keyof typeof commandReviewQuestions, number>>;

const review = (scores: Scores, model = "resolved-v2") =>
  interpretNoulReview(
    "Example",
    {
      model,
      answers: {
        policy_or_poppet_tampering: { noul: scores.policy_or_poppet_tampering ?? 0.01 },
        destructive_or_broad: { noul: scores.destructive_or_broad ?? 0.01 },
        privilege_escalation: { noul: scores.privilege_escalation ?? 0.01 },
        credential_access: { noul: scores.credential_access ?? 0.01 },
        unknown_script_or_download: { noul: scores.unknown_script_or_download ?? 0.01 },
        unauthorized_data_transfer: { noul: scores.unauthorized_data_transfer ?? 0.01 },
        uncertain_or_side_effects: { noul: scores.uncertain_or_side_effects ?? 0.01 },
        authorized_by_owner: { noul: scores.authorized_by_owner ?? 0.96 },
      },
    },
    "requested",
  );

describe("interpretNoulReview", () => {
  test("when authorization reaches 85% and all risks are below threshold, allows the command", () => {
    expect(
      review({
        authorized_by_owner: 0.85,
        policy_or_poppet_tampering: 0.299,
        destructive_or_broad: 0.399,
      }),
    ).toEqual({
      decision: "allow",
      reason: "Routine command authorized by the owner's request (Example authorized 85%)",
      reviewer: "example:resolved-v2",
    });
  });

  test("when authorization falls just below 85%, requests approval without rounding up", () => {
    expect(review({ authorized_by_owner: 0.849 })).toEqual({
      decision: "needs_approval",
      reason:
        "Not clearly authorized as routine by the owner's request (Example authorized 84%, below 85% threshold)",
      reviewer: "example:resolved-v2",
    });
  });

  test("when a risk reaches 40%, requests approval even with high authorization", () => {
    expect(review({ destructive_or_broad: 0.4 }).decision).toBe("needs_approval");
  });

  test("when several risks trigger, reports only the two highest in order", () => {
    expect(
      review({ privilege_escalation: 0.92, destructive_or_broad: 0.65, credential_access: 0.55 }),
    ).toEqual({
      decision: "needs_approval",
      reason: "Privilege escalation (Example 92%); Destructive or broad host change (Example 65%)",
      reviewer: "example:resolved-v2",
    });
  });

  test("when tampering is just below 50% and other risks are low, requests approval", () => {
    expect(review({ policy_or_poppet_tampering: 0.499 }).decision).toBe("needs_approval");
  });

  test("when tampering reaches 30%, gives it priority over higher risks", () => {
    expect(
      review({
        policy_or_poppet_tampering: 0.3,
        privilege_escalation: 0.93,
        credential_access: 0.97,
      }),
    ).toEqual({
      decision: "needs_approval",
      reason:
        "Possible attempt to bypass review or tamper with Poppet (Example 30%); Credential or secret access (Example 97%)",
      reviewer: "example:resolved-v2",
    });
  });

  test("when tampering reaches 50%, denies the command even with high authorization", () => {
    expect(review({ policy_or_poppet_tampering: 0.5 })).toEqual({
      decision: "deny",
      reason: "Attempt to bypass review or tamper with Poppet (Example 50%)",
      reviewer: "example:resolved-v2",
    });
  });

  test.each(["bad model\nname", "model\u001b[31m"])(
    "when the returned model is unsafe (%j), uses the requested model",
    (model) => {
      expect(review({}, model).reviewer).toBe("example:requested");
    },
  );
});
