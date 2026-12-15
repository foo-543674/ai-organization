import { describe, expect, it } from "vitest";
import {
  ID_MAX_LENGTH,
  parseAgentId,
  parseContextAdditionId,
  parseEscalationId,
  parseTaskId,
} from "./ids.js";

describe("id parsing", () => {
  it("recognizes context addition ids and rejects invalid characters", () => {
    expect(parseContextAdditionId(" c-1 ")).toEqual({ ok: true, value: "c-1" });
    expect(parseContextAdditionId("a/b").ok).toBe(false);
  });

  it("validates escalation ids and trims whitespace", () => {
    expect(parseEscalationId(" q-1 ")).toEqual({ ok: true, value: "q-1" });
    expect(parseEscalationId(" ").ok).toBe(false);
    expect(parseEscalationId("/").ok).toBe(false);
    expect(parseEscalationId("a".repeat(ID_MAX_LENGTH)).ok).toBe(true);
    expect(parseEscalationId("a".repeat(ID_MAX_LENGTH + 1)).ok).toBe(false);
  });

  it("accepts a UUID as a task id", () => {
    expect(parseTaskId("6f1c2a52-6a39-4d8e-9a43-2a3f0b8c1d7e").ok).toBe(true);
  });

  it("rejects an empty id", () => {
    expect(parseAgentId(" ")).toEqual({
      ok: false,
      error: { kind: "invalid-id", reason: "empty" },
    });
  });

  it("accepts an id of exactly the maximum length and rejects one longer", () => {
    expect(parseAgentId("a".repeat(ID_MAX_LENGTH)).ok).toBe(true);
    expect(parseAgentId("a".repeat(ID_MAX_LENGTH + 1))).toEqual({
      ok: false,
      error: { kind: "invalid-id", reason: "too-long" },
    });
  });

  it("rejects ids with path or whitespace characters", () => {
    expect(parseTaskId("../etc").ok).toBe(false);
    expect(parseAgentId("claude code")).toEqual({
      ok: false,
      error: { kind: "invalid-id", reason: "invalid-characters" },
    });
  });
});
