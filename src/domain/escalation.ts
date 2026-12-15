import type { DecisionJudgment } from "./decision-judgment.js";
import type { DecisionReason } from "./decision-reason.js";
import type { EscalationQuestion } from "./escalation-question.js";
import type { AgentId, EscalationId, OrganizationId, TaskId } from "./ids.js";
import { err, ok, type Result } from "./result.js";
import type { Task } from "./task.js";

interface QuestionFacts {
  readonly id: EscalationId;
  readonly question: EscalationQuestion;
  readonly raisedAt: Date;
}

interface EscalationFacts extends QuestionFacts {
  readonly organizationId: OrganizationId;
  readonly taskId: TaskId;
  readonly raisedBy: AgentId;
}

export interface OpenEscalation extends EscalationFacts {
  readonly state: "open";
}

export interface Decision {
  readonly judgment: DecisionJudgment;
  readonly reason: DecisionReason;
  readonly decidedAt: Date;
}

export interface AnsweredEscalation extends EscalationFacts {
  readonly state: "answered";
  readonly decision: Decision;
}

export type Escalation = OpenEscalation | AnsweredEscalation;

export type EscalationRefused =
  | { readonly kind: "not-claimed" }
  | { readonly kind: "claimed-by-another-agent"; readonly claimedBy: AgentId }
  | { readonly kind: "already-completed" }
  | { readonly kind: "abandoned" };

export interface AlreadyAnswered {
  readonly kind: "already-answered";
}

export const raiseEscalation = (
  task: Task,
  agentId: AgentId,
  facts: QuestionFacts,
): Result<OpenEscalation, EscalationRefused> => {
  if (task.state === "unclaimed") return err({ kind: "not-claimed" });
  if (task.state === "completed") return err({ kind: "already-completed" });
  if (task.state === "abandoned") return err({ kind: "abandoned" });
  if (task.claimedBy !== agentId) {
    return err({ kind: "claimed-by-another-agent", claimedBy: task.claimedBy });
  }
  return ok({
    ...facts,
    state: "open",
    taskId: task.id,
    organizationId: task.organizationId,
    raisedBy: agentId,
  });
};

export const answerEscalation = (
  escalation: Escalation,
  answer: Pick<Decision, "judgment" | "reason">,
  at: Date,
): Result<AnsweredEscalation, AlreadyAnswered> =>
  escalation.state === "answered"
    ? err({ kind: "already-answered" })
    : ok({ ...escalation, state: "answered", decision: { ...answer, decidedAt: at } });
