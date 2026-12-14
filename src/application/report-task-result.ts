import type { Clock } from "../domain/clock.js";
import type { AgentId, OrganizationId, TaskId } from "../domain/ids.js";
import type { ArtifactText } from "../domain/artifact-text.js";
import { err, type Result } from "../domain/result.js";
import { completeTask, type CompletedTask } from "../domain/task.js";
import type { CompletionRejected, TaskRepository } from "./task-repository.js";

export interface ReportTaskResultDeps {
  readonly tasks: TaskRepository;
  readonly clock: Clock;
}

/** Lets the agent that claimed a task finish it by reporting its artifact. */
export const reportTaskResult =
  (deps: ReportTaskResultDeps) =>
  async (input: {
    readonly organizationId: OrganizationId;
    readonly taskId: TaskId;
    readonly agentId: AgentId;
    readonly artifact: ArtifactText;
  }): Promise<Result<CompletedTask, CompletionRejected>> => {
    const task = await deps.tasks.find(input.organizationId, input.taskId);
    if (task === undefined) return err({ kind: "not-found" });
    const completed = completeTask(task, input.agentId, input.artifact, deps.clock.now());
    if (!completed.ok) return completed;
    return deps.tasks.recordCompletion(completed.value);
  };
