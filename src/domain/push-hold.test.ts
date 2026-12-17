import { describe, expect, it } from "vitest";
import type { AgentId, EscalationId, OrganizationId, TaskId } from "./ids.js";
import {
  decidePushHold,
  keepFindings,
  nextHeldPushStep,
  PUSH_HOLD_FINDINGS_KEPT,
  type PushHold,
} from "./push-hold.js";
import type { WorkflowFinding } from "./workflow-finding.js";

const facts = {
  escalationId: "q-1" as EscalationId,
  organizationId: "org" as OrganizationId,
  taskId: "t-1" as TaskId,
  agentId: "a-1" as AgentId,
  head: "h1",
  base: "b1",
  findings: [{ kind: "not-a-file", path: ".github/workflows" }] as const,
  findingCount: 1,
};
const awaiting: PushHold = { ...facts, state: "awaiting" };
const rejected: PushHold = { ...facts, state: "rejected" };
const approved = (push: Extract<PushHold, { state: "approved" }>["push"]): PushHold => ({
  ...facts,
  state: "approved",
  push,
});

describe("nextHeldPushStep", () => {
  it("asks the owner when the task has no hold yet", () => {
    expect(nextHeldPushStep(undefined, "h1", "b1")).toEqual({ kind: "ask-owner" });
  });

  it("asks again when the commits are not the held ones (other head, or other base)", () => {
    for (const hold of [awaiting, rejected, approved({ kind: "not-pushed" })]) {
      expect(nextHeldPushStep(hold, "h2", "b1")).toEqual({ kind: "ask-owner" });
      expect(nextHeldPushStep(hold, "h1", "b2")).toEqual({ kind: "ask-owner" });
    }
  });

  it("waits for the open question on the same commits instead of asking twice", () => {
    expect(nextHeldPushStep(awaiting, "h1", "b1")).toEqual({ kind: "wait", hold: awaiting });
  });

  it("refuses the same commits the owner rejected", () => {
    expect(nextHeldPushStep(rejected, "h1", "b1")).toEqual({ kind: "refuse", hold: rejected });
  });

  it("pushes approved commits not pushed yet, also after a failed try", () => {
    for (const push of [{ kind: "not-pushed" }, { kind: "not-pushed", failure: "x" }] as const) {
      const hold = approved(push);
      expect(nextHeldPushStep(hold, "h1", "b1")).toEqual({ kind: "push", hold });
    }
  });

  it("asks again once the approval is spent (the commits changed after it)", () => {
    expect(nextHeldPushStep(approved({ kind: "changed" }), "h1", "b1")).toEqual({
      kind: "ask-owner",
    });
  });
});

describe("decidePushHold", () => {
  it("approves an awaiting hold, not pushed yet", () => {
    expect(decidePushHold(awaiting, "approved")).toEqual({
      ok: true,
      value: { ...facts, state: "approved", push: { kind: "not-pushed" } },
    });
  });

  it("rejects an awaiting hold", () => {
    expect(decidePushHold(awaiting, "rejected")).toEqual({ ok: true, value: rejected });
  });

  it("refuses a second decision", () => {
    for (const hold of [rejected, approved({ kind: "pushed" })]) {
      expect(decidePushHold(hold, "approved")).toEqual({
        ok: false,
        error: { kind: "push-already-decided" },
      });
    }
  });
});

describe("keepFindings", () => {
  const finding = (line: number): WorkflowFinding => ({
    kind: "term",
    path: ".github/workflows/ci.yml",
    line,
    term: "secrets",
    text: "x",
  });
  const many = (n: number) => Array.from({ length: n }, (_, index) => finding(index + 1));

  it.each([1, PUSH_HOLD_FINDINGS_KEPT - 1, PUSH_HOLD_FINDINGS_KEPT])(
    "keeps all of %i findings",
    (n) => {
      expect(keepFindings(many(n))).toEqual({ findings: many(n), findingCount: n });
    },
  );

  it("keeps the first ones of more findings, with the count of all", () => {
    const kept = keepFindings(many(PUSH_HOLD_FINDINGS_KEPT + 1));
    expect(kept.findings).toEqual(many(PUSH_HOLD_FINDINGS_KEPT));
    expect(kept.findingCount).toBe(PUSH_HOLD_FINDINGS_KEPT + 1);
  });
});
