import { describe, expect, it } from "vitest";
import { parseDecisionJudgment, DECISION_JUDGMENT_MAX_LENGTH } from "./decision-judgment.js";

describe("parseDecisionJudgment", () => {
  it("rejects an empty value", () => {
    expect(parseDecisionJudgment("")).toEqual({
      ok: false,
      error: { kind: "invalid-decision-judgment", reason: "empty" },
    });
  });

  it("rejects a value made only of whitespace", () => {
    expect(parseDecisionJudgment("  \n\t ").ok).toBe(false);
  });

  it("accepts a one-character value", () => {
    expect(parseDecisionJudgment("a")).toEqual({ ok: true, value: "a" });
  });

  it("trims surrounding whitespace", () => {
    expect(parseDecisionJudgment("  調べて  ")).toEqual({ ok: true, value: "調べて" });
  });

  it("accepts a value of exactly the maximum length", () => {
    expect(parseDecisionJudgment("x".repeat(DECISION_JUDGMENT_MAX_LENGTH)).ok).toBe(true);
  });

  it("accepts one character below the maximum", () => {
    expect(parseDecisionJudgment("x".repeat(3999)).ok).toBe(true);
  });

  it("rejects a value one character over the maximum length", () => {
    expect(parseDecisionJudgment("x".repeat(DECISION_JUDGMENT_MAX_LENGTH + 1))).toEqual({
      ok: false,
      error: { kind: "invalid-decision-judgment", reason: "too-long" },
    });
  });
});
