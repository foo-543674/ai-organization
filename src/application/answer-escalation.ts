import type { Clock } from "../domain/clock.js";
import {
  parseDecisionJudgment,
  type InvalidDecisionJudgment,
} from "../domain/decision-judgment.js";
import { parseDecisionReason, type InvalidDecisionReason } from "../domain/decision-reason.js";
import { answerEscalation as answer, type AnsweredEscalation } from "../domain/escalation.js";
import type { EscalationId, OrganizationId } from "../domain/ids.js";
import type { RequestText } from "../domain/request-text.js";
import { err, ok, type Result } from "../domain/result.js";
import type { AnswerRejected, EscalationRepository } from "./escalation-repository.js";
import type { EventIdIssuer } from "./event-log.js";
import type { TaskRepository } from "./task-repository.js";

export interface AnswerEscalationDeps {
  readonly tasks: TaskRepository;
  readonly escalations: EscalationRepository;
  readonly eventIds: EventIdIssuer;
  readonly clock: Clock;
}

type Refusal = AnswerRejected | InvalidDecisionJudgment | InvalidDecisionReason;
type Answer = AnsweredEscalation & { readonly taskRequest: RequestText };

export const answerEscalation =
  (deps: AnswerEscalationDeps) =>
  async (input: {
    readonly organizationId: OrganizationId;
    readonly escalationId: EscalationId;
    readonly judgment: string;
    readonly reason: string;
  }): Promise<Result<Answer, Refusal>> => {
    const judgment = parseDecisionJudgment(input.judgment);
    if (!judgment.ok) return judgment;
    const reason = parseDecisionReason(input.reason);
    if (!reason.ok) return reason;
    const { organizationId, escalationId } = input;
    const escalation = await deps.escalations.find(organizationId, escalationId);
    if (escalation === undefined) return err({ kind: "not-found" });
    const at = deps.clock.now();
    const result = answer(escalation, { judgment: judgment.value, reason: reason.value }, at);
    if (!result.ok) return result;
    const task = await deps.tasks.find(organizationId, escalation.taskId);
    if (task === undefined) throw new Error("escalation has no task");
    const saved = await deps.escalations.recordAnswer(result.value, {
      id: deps.eventIds.issue(),
      recordedBy: { kind: "owner" },
      kind: "decision-recorded",
      organizationId,
      taskId: task.id,
      escalationId,
      occurredAt: at,
    });
    return saved.ok ? ok({ ...saved.value, taskRequest: task.request }) : saved;
  };
