import type { TaskId } from "../domain/ids.js";
import type { PullRequestObservation } from "../domain/pull-request-watch.js";
import type { Result } from "../domain/result.js";
import type { PullRequestRef } from "../domain/task.js";

/**
 * Reads the state of a task's pull request for the server's watch (ADR 0008): whether it was
 * merged or closed, its head commit, the outcome of that commit's checks and whether it conflicts
 * with its base branch. Read-only.
 */
export interface PullRequestReading {
  observe(
    taskId: TaskId,
    pullRequest: PullRequestRef,
  ): Promise<Result<PullRequestObservation, string>>;
  /** The open pull request from the task's branch, if there is one (ADR 0008 "移行"). */
  findOpen(taskId: TaskId): Promise<Result<PullRequestRef | undefined, string>>;
}
