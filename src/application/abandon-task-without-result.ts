import { tailOfAgentOutput } from "../domain/agent-output-tail.js";
import type { Clock } from "../domain/clock.js";
import type { AgentId, OrganizationId, TaskId } from "../domain/ids.js";
import { err, type Result } from "../domain/result.js";
import {
  abandonTask,
  type AbandonedTask,
  type AbandonmentRefused,
  type RunEnding,
} from "../domain/task.js";
import type { EscalationRepository } from "./escalation-repository.js";
import type { TaskRepository } from "./task-repository.js";

export interface AbandonTaskWithoutResultDeps {
  readonly tasks: TaskRepository;
  readonly escalations: EscalationRepository;
  readonly clock: Clock;
}

export type AbandonmentSkipped =
  AbandonmentRefused | { readonly kind: "not-found" } | { readonly kind: "escalated" };

/**
 * Settles a task after a run of the executor working on it ended. A run that reported a result
 * completed the task, and a run that asked the owner leaves it waiting for the decision. Any
 * other ending would leave the task claimed with nobody working on it, so the task is abandoned
 * with how the run ended and the end of the agent's output, for the owner to see.
 */
export const abandonTaskWithoutResult =
  (deps: AbandonTaskWithoutResultDeps) =>
  async (input: {
    readonly organizationId: OrganizationId;
    readonly taskId: TaskId;
    readonly agentId: AgentId;
    readonly runStartedAt: Date;
    readonly runEnding: RunEnding;
    readonly output: string;
  }): Promise<Result<AbandonedTask, AbandonmentSkipped>> => {
    const task = await deps.tasks.find(input.organizationId, input.taskId);
    if (task === undefined) return err({ kind: "not-found" });
    const escalations = await deps.escalations.list(input.organizationId);
    const askedDuringRun = escalations.some(
      (escalation) =>
        escalation.taskId === input.taskId &&
        escalation.raisedBy === input.agentId &&
        escalation.raisedAt.getTime() >= input.runStartedAt.getTime(),
    );
    if (askedDuringRun) return err({ kind: "escalated" });
    const abandoned = abandonTask(
      task,
      input.agentId,
      { runEnding: input.runEnding, outputTail: tailOfAgentOutput(input.output) },
      deps.clock.now(),
    );
    if (!abandoned.ok) return abandoned;
    return deps.tasks.recordAbandonment(abandoned.value, input.runStartedAt);
  };
