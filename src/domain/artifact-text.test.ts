import { describe, expect, it } from "vitest";
import { ARTIFACT_TEXT_MAX_LENGTH, parseArtifactText } from "./artifact-text.js";

describe("parseArtifactText", () => {
  it("rejects an artifact made only of whitespace", () => {
    expect(parseArtifactText(" \n ")).toEqual({
      ok: false,
      error: { kind: "invalid-artifact-text", reason: "empty" },
    });
  });

  it("accepts a one-character artifact and trims it", () => {
    expect(parseArtifactText(" a ")).toEqual({ ok: true, value: "a" });
  });

  it("accepts an artifact of exactly the maximum length", () => {
    expect(parseArtifactText("x".repeat(ARTIFACT_TEXT_MAX_LENGTH)).ok).toBe(true);
  });

  it("rejects an artifact one character over the maximum length", () => {
    expect(parseArtifactText("x".repeat(ARTIFACT_TEXT_MAX_LENGTH + 1))).toEqual({
      ok: false,
      error: { kind: "invalid-artifact-text", reason: "too-long" },
    });
  });
});
