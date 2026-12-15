import { describe, expect, it } from "vitest";
import { parseEscalationQuestion, ESCALATION_QUESTION_MAX_LENGTH } from "./escalation-question.js";

describe("parseEscalationQuestion", () => {
  it("rejects an empty value", () => {
    expect(parseEscalationQuestion("")).toEqual({
      ok: false,
      error: { kind: "invalid-escalation-question", reason: "empty" },
    });
  });

  it("rejects a value made only of whitespace", () => {
    expect(parseEscalationQuestion("  \n\t ").ok).toBe(false);
  });

  it("accepts a one-character value", () => {
    expect(parseEscalationQuestion("a")).toEqual({ ok: true, value: "a" });
  });

  it("trims surrounding whitespace", () => {
    expect(parseEscalationQuestion("  調べて  ")).toEqual({ ok: true, value: "調べて" });
  });

  it("accepts a value of exactly the maximum length", () => {
    expect(parseEscalationQuestion("x".repeat(ESCALATION_QUESTION_MAX_LENGTH)).ok).toBe(true);
  });

  it("accepts one character below the maximum", () => {
    expect(parseEscalationQuestion("x".repeat(3999)).ok).toBe(true);
  });

  it("rejects a value one character over the maximum length", () => {
    expect(parseEscalationQuestion("x".repeat(ESCALATION_QUESTION_MAX_LENGTH + 1))).toEqual({
      ok: false,
      error: { kind: "invalid-escalation-question", reason: "too-long" },
    });
  });
});
