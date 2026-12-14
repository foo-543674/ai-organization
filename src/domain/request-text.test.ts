import { describe, expect, it } from "vitest";
import { parseRequestText, REQUEST_TEXT_MAX_LENGTH } from "./request-text.js";

describe("parseRequestText", () => {
  it("rejects an empty request", () => {
    expect(parseRequestText("")).toEqual({
      ok: false,
      error: { kind: "invalid-request-text", reason: "empty" },
    });
  });

  it("rejects a request made only of whitespace", () => {
    expect(parseRequestText("  \n\t ").ok).toBe(false);
  });

  it("accepts a one-character request", () => {
    expect(parseRequestText("a")).toEqual({ ok: true, value: "a" });
  });

  it("trims surrounding whitespace", () => {
    expect(parseRequestText("  調べて  ")).toEqual({ ok: true, value: "調べて" });
  });

  it("accepts a request of exactly the maximum length", () => {
    expect(parseRequestText("x".repeat(REQUEST_TEXT_MAX_LENGTH)).ok).toBe(true);
  });

  it("rejects a request one character over the maximum length", () => {
    expect(parseRequestText("x".repeat(REQUEST_TEXT_MAX_LENGTH + 1))).toEqual({
      ok: false,
      error: { kind: "invalid-request-text", reason: "too-long" },
    });
  });
});
