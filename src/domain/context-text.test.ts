import { describe, expect, it } from "vitest";
import { parseContextText, CONTEXT_TEXT_MAX_LENGTH } from "./context-text.js";

describe("parseContextText", () => {
  it("rejects an empty value", () => {
    expect(parseContextText("")).toEqual({
      ok: false,
      error: { kind: "invalid-context-text", reason: "empty" },
    });
  });

  it("rejects a value made only of whitespace", () => {
    expect(parseContextText("  \n\t ").ok).toBe(false);
  });

  it("accepts a one-character value", () => {
    expect(parseContextText("a")).toEqual({ ok: true, value: "a" });
  });

  it("trims surrounding whitespace", () => {
    expect(parseContextText("  調べて  ")).toEqual({ ok: true, value: "調べて" });
  });

  it("accepts a value of exactly the maximum length", () => {
    expect(parseContextText("x".repeat(CONTEXT_TEXT_MAX_LENGTH)).ok).toBe(true);
  });

  it("accepts one character below the maximum", () => {
    expect(parseContextText("x".repeat(19_999)).ok).toBe(true);
  });

  it("rejects a value one character over the maximum length", () => {
    expect(parseContextText("x".repeat(CONTEXT_TEXT_MAX_LENGTH + 1))).toEqual({
      ok: false,
      error: { kind: "invalid-context-text", reason: "too-long" },
    });
  });
});
