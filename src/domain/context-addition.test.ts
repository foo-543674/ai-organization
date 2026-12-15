import { describe, expect, it } from "vitest";
import { placeContextAddition } from "./context-addition.js";
import { parseContextLayerId } from "./context-layer.js";
import type { ContextText } from "./context-text.js";
import type { DecisionJudgment } from "./decision-judgment.js";
import type { DecisionReason } from "./decision-reason.js";
import type { EscalationQuestion } from "./escalation-question.js";
import type { AgentId, ContextAdditionId, EscalationId, OrganizationId, TaskId } from "./ids.js";

const open = {
  id: "q" as EscalationId,
  taskId: "t" as TaskId,
  organizationId: "org" as OrganizationId,
  state: "open" as const,
  question: "which?" as EscalationQuestion,
  raisedAt: new Date(0),
  raisedBy: "a" as AgentId,
};
const answered = {
  ...open,
  state: "answered" as const,
  decision: {
    judgment: "A" as DecisionJudgment,
    reason: "fast" as DecisionReason,
    decidedAt: new Date(1),
  },
};
const facts = {
  id: "c" as ContextAdditionId,
  addedAt: new Date(2),
  addedBy: "curator" as AgentId,
  text: "prefer speed" as ContextText,
};

describe("placeContextAddition", () => {
  it("requires a recorded decision", () => {
    expect(placeContextAddition(open, { ...facts, layer: "one-off" })).toEqual({
      ok: false,
      error: { kind: "decision-not-recorded" },
    });
  });

  it.each([
    ["one-off", "task", "kept-with-task"],
    ["purpose-context", "organization", "applied"],
    ["universal-way-of-thinking", "owner", "awaiting-owner-review"],
    ["situational-way-of-thinking", "owner", "awaiting-owner-review"],
  ] as const)("routes %s to %s", (layer, owner, placement) => {
    expect(parseContextLayerId(layer)).toEqual({ ok: true, value: layer });
    expect(placeContextAddition(answered, { ...facts, layer })).toMatchObject({
      ok: true,
      value: { ...facts, layer, owner, placement, escalationId: "q", taskId: "t" },
    });
  });

  it("rejects unknown layers", () => {
    expect(parseContextLayerId("../other").ok).toBe(false);
  });
});
