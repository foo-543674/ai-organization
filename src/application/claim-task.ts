import {
  authorizeAgentOperation,
  type AgentIdentity,
  type NotPermitted,
} from "../domain/agent-identity.js";
import type { Clock } from "../domain/clock.js";
import type { OrganizationId, TaskId } from "../domain/ids.js";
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
    readonly identity: AgentIdentity;
  }): Promise<Result<ClaimedTask, ClaimRejected | NotPermitted>> => {
    const permission = authorizeAgentOperation(input.identity, {
      kind: "claim",
      taskId: input.taskId,
    });
    if (!permission.ok) return permission;
    const task = await deps.tasks.find(input.organizationId, input.taskId);
    if (task === undefined) return err({ kind: "not-found" });
    const claimed = claimTask(task, input.identity.agentId, deps.clock.now());
    if (!claimed.ok) return claimed;
    return deps.tasks.recordClaim(claimed.value);
  };
