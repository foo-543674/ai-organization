import { describe, expect, it } from "vitest";
import type { AgentId, EscalationId, OrganizationId, TaskId } from "./ids.js";
import { decidePushHold, nextHeldPushStep, type PushHold } from "./push-hold.js";

const facts = {
  escalationId: "q-1" as EscalationId,
  organizationId: "org" as OrganizationId,
  taskId: "t-1" as TaskId,
  agentId: "a-1" as AgentId,
  head: "h1",
  base: "b1",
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
