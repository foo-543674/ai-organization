import type {
  PullRequestReading,
  ThreadResolution,
} from "../../application/pull-request-reading.js";
import {
  isListedAuthor,
  type ListedAuthor,
  type ReadComment,
} from "../../domain/pull-request-discussion.js";
import { ok } from "../../domain/result.js";
import { taskBranch } from "../code/task-worktrees.js";
import { PASSING_CONCLUSIONS, summarizeChecks } from "./github-code-publication.js";
import type { GitHubRepositoryApi, RawComment } from "./github-api.js";

/** A comment with its text only when a listed author wrote it (ADR 0008 decision 7). */
const keptFor =
  (listed: readonly ListedAuthor[]) =>
  (comment: RawComment): ReadComment => {
    const { body, ...rest } = comment;
    return isListedAuthor(comment.author, listed) ? { ...rest, body } : rest;
  };

/** Resolves review threads with a token that may write pull requests (ADR 0008 decision 7). */
export const gitHubThreadResolution = (github: GitHubRepositoryApi): ThreadResolution => ({
  resolve: async (threadId) => {
    const token = await github.issueToken();
    if (!token.ok) return token;
    return github.resolveThread(token.value, threadId);
  },
});

/**
 * Reads a task's pull request for the server's watch through the Organization's GitHub App, with
 * a token that may only read pull requests and checks (ADR 0008 decision 3): merged or closed,
 * or open with the outcome of its head commit's checks, the names of those that did not pass and
 * whether it conflicts with its base branch. Its comments are read with the same token; the text
 * of a comment by an author outside `commentAuthors` is dropped here, at the boundary, so it never
 * reaches the watch, the database or an agent.
 */
export const gitHubPullRequestReading = (
  github: GitHubRepositoryApi,
  commentAuthors: readonly ListedAuthor[] = [],
): PullRequestReading => ({
  readDiscussion: async (pullRequest) => {
    const token = await github.issueWatchToken();
    if (!token.ok) return token;
    const read = await github.pullRequestDiscussion(token.value, pullRequest.number);
    if (!read.ok) return read;
    const keep = keptFor(commentAuthors);
    return ok({
      threads: read.value.threads.map((thread) => ({
        ...thread,
        comments: thread.comments.map(keep),
      })),
      reviews: read.value.reviews.map((review) => ({ ...keep(review), state: review.state })),
      comments: read.value.comments.map(keep),
    });
  },

  writeAccessOf: async (login) => {
    const token = await github.issueWatchToken();
    if (!token.ok) return token;
    return github.writeAccessOf(token.value, login);
  },

  observe: async (_taskId, pullRequest) => {
    const token = await github.issueWatchToken();
    if (!token.ok) return token;
    const read = await github.pullRequestState(token.value, pullRequest.number);
    if (!read.ok) return read;
    if (read.value.merged) return ok({ state: "merged" });
    if (read.value.state === "closed") return ok({ state: "closed" });
    const runs = await github.checkRuns(token.value, read.value.head);
    if (!runs.ok) return runs;
    const { mergeable } = read.value;
    return ok({
      state: "open",
      head: read.value.head,
      checks: summarizeChecks(runs.value),
      failedChecks: runs.value
        .filter(
          (run) => run.status === "completed" && !PASSING_CONCLUSIONS.has(run.conclusion ?? ""),
        )
        .map((run) => run.name),
      conflicts: mergeable === null ? "unknown" : mergeable ? "no" : "yes",
    });
  },

  // The branch is the one the server pushes the task's commits to; the list is asked for the
  // Organization's own branch (`<owner>:aiorg/<task>`), never a fork's.
  findOpen: async (taskId) => {
    const token = await github.issueWatchToken();
    if (!token.ok) return token;
    const found = await github.findOpenPullRequest(token.value, taskBranch(taskId));
    if (!found.ok) return found;
    return ok(
      found.value === undefined ? undefined : { number: found.value.number, url: found.value.url },
    );
  },
});
