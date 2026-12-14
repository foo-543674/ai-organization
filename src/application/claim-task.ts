import type { Clock } from "../domain/clock.js";
import type { AgentId, OrganizationId, TaskId } from "../domain/ids.js";
import { err, type Result } from "../domain/result.js";
import { claimTask, type ClaimedTask } from "../domain/task.js";
import type { ClaimRejected, TaskRepository } from "./task-repository.js";

export interface ClaimTaskDeps {
  readonly tasks: TaskRepository;
  readonly clock: Clock;
}

/**
 * Lets an agent take on a task before working on it, so no two agents do the same task.
 * The domain rule decides within this process; the repository's conditional write decides
 * between concurrent agents.
 */
export const claimTaskForAgent =
  (deps: ClaimTaskDeps) =>
  async (input: {
    readonly organizationId: OrganizationId;
    readonly taskId: TaskId;
    readonly agentId: AgentId;
  }): Promise<Result<ClaimedTask, ClaimRejected>> => {
    const task = await deps.tasks.find(input.organizationId, input.taskId);
    if (task === undefined) return err({ kind: "not-found" });
    const claimed = claimTask(task, input.agentId, deps.clock.now());
    if (!claimed.ok) return claimed;
    return deps.tasks.recordClaim(claimed.value);
  };
