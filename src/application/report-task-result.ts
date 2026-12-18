import {
  authorizeAgentOperation,
  type AgentIdentity,
  type NotPermitted,
} from "../domain/agent-identity.js";
import type { Clock } from "../domain/clock.js";
import type { OrganizationId, TaskId } from "../domain/ids.js";
import type { ArtifactText } from "../domain/artifact-text.js";
import { err, type Result } from "../domain/result.js";
import { reportTask, type AwaitingPullRequestTask, type CompletedTask } from "../domain/task.js";
import type { CompletionRejected, TaskRepository } from "./task-repository.js";

export interface ReportTaskResultDeps {
  readonly tasks: TaskRepository;
  readonly clock: Clock;
}

/**
 * Lets the agent that claimed a task report its artifact. The task is completed, unless the
 * server opened a pull request for it: then it waits for that pull request's outcome (ADR 0008).
 */
export const reportTaskResult =
  (deps: ReportTaskResultDeps) =>
  async (input: {
    readonly organizationId: OrganizationId;
    readonly taskId: TaskId;
    readonly identity: AgentIdentity;
    readonly artifact: ArtifactText;
  }): Promise<
    Result<CompletedTask | AwaitingPullRequestTask, CompletionRejected | NotPermitted>
  > => {
    const permission = authorizeAgentOperation(input.identity, {
      kind: "report",
      taskId: input.taskId,
    });
    if (!permission.ok) return permission;
    const task = await deps.tasks.find(input.organizationId, input.taskId);
    if (task === undefined) return err({ kind: "not-found" });
    const pullRequest = await deps.tasks.findPullRequest(input.organizationId, input.taskId);
    const reported = reportTask(
      task,
      input.identity.agentId,
      input.artifact,
      deps.clock.now(),
      pullRequest,
    );
    if (!reported.ok) return reported;
    return deps.tasks.recordReport(reported.value);
  };
