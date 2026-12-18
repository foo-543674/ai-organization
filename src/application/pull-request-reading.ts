import type { TaskId } from "../domain/ids.js";
import type { PullRequestDiscussion, WriteAccess } from "../domain/pull-request-discussion.js";
import type { PullRequestObservation } from "../domain/pull-request-watch.js";
import type { Result } from "../domain/result.js";
import type { PullRequestRef } from "../domain/task.js";

/**
 * Reads the state of a task's pull request for the server's watch (ADR 0008): whether it was
 * merged or closed, its head commit, the outcome of that commit's checks and whether it conflicts
 * with its base branch; its review threads, reviews and conversation comments; and whether an
 * author may write to the repository. Read-only.
 */
export interface PullRequestReading {
  observe(
    taskId: TaskId,
    pullRequest: PullRequestRef,
  ): Promise<Result<PullRequestObservation, string>>;
  /** The open pull request from the task's branch, if there is one (ADR 0008 "移行"). */
  findOpen(taskId: TaskId): Promise<Result<PullRequestRef | undefined, string>>;
  /**
   * The pull request's comments (ADR 0008 decision 7). The text of a comment is kept only when its
   * author is listed (`ListedAuthor`): what anyone else wrote is never read into the server.
   */
  readDiscussion(pullRequest: PullRequestRef): Promise<Result<PullRequestDiscussion, string>>;
  /**
   * Whether the account may write to the repository, as GitHub answers it. A failure is an error
   * naming what the App lacks when GitHub refused for want of a permission.
   */
  writeAccessOf(login: string): Promise<Result<Exclude<WriteAccess, "unknown">, string>>;
}

/** Resolves a review thread of a task's pull request, unread (ADR 0008 decision 7). */
export interface ThreadResolution {
  resolve(threadId: string): Promise<Result<void, string>>;
}
