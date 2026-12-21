import type { TaskId } from "../domain/ids.js";
import type { PullRequestDiscussion, WriteAccess } from "../domain/pull-request-discussion.js";
import type { MergeState, PullRequestObservation } from "../domain/pull-request-watch.js";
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
  /**
   * GitHub's view of whether the open pull request can be merged, and how many files it changes
   * (ADR 0008 decisions 25-27). A failure is an error naming what the App lacks when GitHub
   * refused for want of a permission.
   */
  readMergeState(pullRequest: PullRequestRef): Promise<Result<MergeState, string>>;
}

/** Resolves a review thread of a task's pull request, unread (ADR 0008 decision 7). */
export interface ThreadResolution {
  resolve(threadId: string): Promise<Result<void, string>>;
}

/**
 * What the server does itself to a task's pull request to end it (ADR 0008 decisions 25 and 27):
 * reserve GitHub's auto-merge, merge it at a given head (refused if the head moved), or close it;
 * and whether the repository allows auto-merge, which decides whether it does the first two at all
 * (ADR 0009).
 */
export interface PullRequestMerging {
  /**
   * Whether the work repository allows GitHub's auto-merge (ADR 0009). Read here, with the writing
   * token, and not through PullRequestReading: GitHub shows a repository's merge settings only to
   * a caller that may write its contents, so the read-only watch token could not read it. A
   * failure (an error naming the permission when GitHub left the setting out) is never "not
   * allowed".
   */
  autoMergeAllowed(): Promise<Result<boolean, string>>;
  reserveAutoMerge(pullRequest: PullRequestRef): Promise<Result<void, string>>;
  merge(pullRequest: PullRequestRef, head: string): Promise<Result<void, string>>;
  close(pullRequest: PullRequestRef): Promise<Result<void, string>>;
}
