import type { TaskId } from "../domain/ids.js";
import type { PullRequestObservation } from "../domain/pull-request-watch.js";
import type { Result } from "../domain/result.js";
import type { PullRequestRef } from "../domain/task.js";

/**
 * Reads the state of a task's pull request for the server's watch (ADR 0008): whether it was
 * merged or closed, its head commit and the outcome of that commit's checks. Read-only.
 */
export interface PullRequestReading {
  observe(
    taskId: TaskId,
    pullRequest: PullRequestRef,
  ): Promise<Result<PullRequestObservation, string>>;
}
