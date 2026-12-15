import type { Clock } from "../domain/clock.js";
import { raiseEscalation as raise, type OpenEscalation } from "../domain/escalation.js";
import {
  parseEscalationQuestion,
  type InvalidEscalationQuestion,
} from "../domain/escalation-question.js";
import type { AgentId, OrganizationId, TaskId } from "../domain/ids.js";
import { err, type Result } from "../domain/result.js";
import type {
  EscalationIdIssuer,
  EscalationRepository,
  RaiseRejected,
} from "./escalation-repository.js";
import type { EventIdIssuer } from "./event-log.js";
import type { TaskRepository } from "./task-repository.js";

export interface RaiseEscalationDeps {
  readonly tasks: TaskRepository;
  readonly escalations: EscalationRepository;
  readonly escalationIds: EscalationIdIssuer;
  readonly eventIds: EventIdIssuer;
  readonly clock: Clock;
}

export const raiseEscalation =
  (deps: RaiseEscalationDeps) =>
  async (input: {
    readonly organizationId: OrganizationId;
    readonly taskId: TaskId;
    readonly agentId: AgentId;
    readonly question: string;
  }): Promise<Result<OpenEscalation, RaiseRejected | InvalidEscalationQuestion>> => {
    const question = parseEscalationQuestion(input.question);
    if (!question.ok) return question;
    const task = await deps.tasks.find(input.organizationId, input.taskId);
    if (task === undefined) return err({ kind: "not-found" });
    const raisedAt = deps.clock.now();
    const result = raise(task, input.agentId, {
      id: deps.escalationIds.issue(),
      question: question.value,
      raisedAt,
    });
    if (!result.ok) return result;
    return deps.escalations.raise(result.value, {
      id: deps.eventIds.issue(),
      kind: "escalation-raised",
      organizationId: task.organizationId,
      taskId: task.id,
      escalationId: result.value.id,
      occurredAt: raisedAt,
    });
  };
