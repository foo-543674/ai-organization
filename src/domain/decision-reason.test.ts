import { describe, expect, it } from "vitest";
import { parseDecisionReason, DECISION_REASON_MAX_LENGTH } from "./decision-reason.js";

describe("parseDecisionReason", () => {
  it("rejects an empty value", () => {
    expect(parseDecisionReason("")).toEqual({
      ok: false,
      error: { kind: "invalid-decision-reason", reason: "empty" },
    });
  });

  it("rejects a value made only of whitespace", () => {
    expect(parseDecisionReason("  \n\t ").ok).toBe(false);
  });

  it("accepts a one-character value", () => {
    expect(parseDecisionReason("a")).toEqual({ ok: true, value: "a" });
  });

  it("trims surrounding whitespace", () => {
    expect(parseDecisionReason("  調べて  ")).toEqual({ ok: true, value: "調べて" });
  });

  it("accepts a value of exactly the maximum length", () => {
    expect(parseDecisionReason("x".repeat(DECISION_REASON_MAX_LENGTH)).ok).toBe(true);
  });

  it("accepts one character below the maximum", () => {
    expect(parseDecisionReason("x".repeat(3999)).ok).toBe(true);
  });

  it("rejects a value one character over the maximum length", () => {
    expect(parseDecisionReason("x".repeat(DECISION_REASON_MAX_LENGTH + 1))).toEqual({
      ok: false,
      error: { kind: "invalid-decision-reason", reason: "too-long" },
    });
  });
});
