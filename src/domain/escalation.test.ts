import { describe, expect, it } from "vitest";
import { answerEscalation, raiseEscalation } from "./escalation.js";
import type { AgentOutputTail } from "./agent-output-tail.js";
import type { ArtifactText } from "./artifact-text.js";
import type { DecisionJudgment } from "./decision-judgment.js";
import type { DecisionReason } from "./decision-reason.js";
import type { EscalationQuestion } from "./escalation-question.js";
import type { AgentId, EscalationId, OrganizationId, TaskId } from "./ids.js";
import type { RequestText } from "./request-text.js";
import { openTask, type AbandonedTask, type ClaimedTask } from "./task.js";

const at = new Date(0);
const agent = "a" as AgentId;
const org = "org" as OrganizationId;
const task = openTask({
  id: "t" as TaskId,
  organizationId: org,
  request: "compare" as RequestText,
  createdAt: at,
});
const claimed: ClaimedTask = { ...task, state: "claimed", claimedBy: agent, claimedAt: at };
const completed = {
  ...claimed,
  state: "completed" as const,
  completedAt: at,
  artifact: "done" as ArtifactText,
};
const abandoned: AbandonedTask = {
  ...claimed,
  state: "abandoned",
  abandonedAt: at,
  runEnding: "timed-out",
  outputTail: "" as AgentOutputTail,
};
const facts = {
  id: "q" as EscalationId,
  question: "which?" as EscalationQuestion,
  raisedAt: at,
};
const open = {
  ...facts,
  state: "open" as const,
  organizationId: org,
  taskId: task.id,
  raisedBy: agent,
};
const answer = { judgment: "A" as DecisionJudgment, reason: "fast" as DecisionReason };
const answered = { ...open, state: "answered" as const, decision: { ...answer, decidedAt: at } };

describe("raiseEscalation", () => {
  it("lets the claimant ask for a decision", () => {
    expect(raiseEscalation(claimed, agent, facts)).toEqual({ ok: true, value: open });
  });

  it("requires a claim", () => {
    expect(raiseEscalation(task, agent, facts)).toEqual({
      ok: false,
      error: { kind: "not-claimed" },
    });
  });

  it("identifies the actual claimant", () => {
    expect(raiseEscalation(claimed, "b" as AgentId, facts)).toEqual({
      ok: false,
      error: { kind: "claimed-by-another-agent", claimedBy: agent },
    });
  });

  it("refuses a completed task", () => {
    expect(raiseEscalation(completed, agent, facts)).toEqual({
      ok: false,
      error: { kind: "already-completed" },
    });
  });

  it("refuses an abandoned task", () => {
    expect(raiseEscalation(abandoned, agent, facts)).toEqual({
      ok: false,
      error: { kind: "abandoned" },
    });
  });
});

describe("answerEscalation", () => {
  it("records both parts of the decision once", () => {
    expect(answerEscalation(open, answer, at)).toEqual({ ok: true, value: answered });
    expect(answerEscalation(answered, answer, at)).toEqual({
      ok: false,
      error: { kind: "already-answered" },
    });
  });
});
