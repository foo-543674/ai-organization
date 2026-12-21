import type {
  PullRequestMerging,
  PullRequestReading,
  ThreadResolution,
} from "../../application/pull-request-reading.js";
import type { MergeState } from "../../domain/pull-request-watch.js";
import {
  isListedAuthor,
  type ListedAuthor,
  type ReadComment,
} from "../../domain/pull-request-discussion.js";
import { ok } from "../../domain/result.js";
import { taskBranch } from "../code/task-worktrees.js";
import { PASSING_CONCLUSIONS, summarizeChecks } from "./github-code-publication.js";
import type { GitHubRepositoryApi, RawComment, RawMergeState } from "./github-api.js";

/** A comment with its text only when a listed author wrote it (ADR 0008 decision 7). */
const keptFor =
  (listed: readonly ListedAuthor[]) =>
  (comment: RawComment): ReadComment => {
    const { body, ...rest } = comment;
    return isListedAuthor(comment.author, listed) ? { ...rest, body } : rest;
  };

const MERGE_STATUSES: Readonly<Record<string, MergeState["status"]>> = {
  BEHIND: "behind",
  BLOCKED: "blocked",
  CLEAN: "clean",
  DIRTY: "dirty",
  HAS_HOOKS: "has-hooks",
  UNSTABLE: "unstable",
};
const REVIEW_DECISIONS: Readonly<Record<string, MergeState["review"]>> = {
  APPROVED: "approved",
  CHANGES_REQUESTED: "changes-requested",
  REVIEW_REQUIRED: "review-required",
};

/**
 * GitHub's merge state in the watch's terms. A status GitHub may add later reads as unknown (the
 * watch then waits), and the deprecated DRAFT status as the draft it is (`isDraft` says so too).
 */
export const toMergeState = (raw: RawMergeState): MergeState => ({
  draft: raw.draft,
  changedFiles: raw.changedFiles,
  status: MERGE_STATUSES[raw.mergeStateStatus] ?? "unknown",
  review: raw.reviewDecision === null ? "none" : (REVIEW_DECISIONS[raw.reviewDecision] ?? "none"),
  codeOwnerRequested: raw.codeOwnerRequested,
  autoMergeReserved: raw.autoMergeReserved,
});

/**
 * Reserves auto-merge, merges and closes the tasks' pull requests with a token that may write
 * contents and pull requests, issued for each (ADR 0008 decisions 25 and 27); reads with the same
 * kind of token whether the repository allows auto-merge (ADR 0009).
 */
export const gitHubPullRequestMerging = (github: GitHubRepositoryApi): PullRequestMerging => ({
  autoMergeAllowed: async () => {
    const token = await github.issueToken();
    if (!token.ok) return token;
    return github.autoMergeAllowed(token.value);
  },
  reserveAutoMerge: async (pullRequest) => {
    const token = await github.issueToken();
    if (!token.ok) return token;
    const read = await github.pullRequestState(token.value, pullRequest.number);
    if (!read.ok) return read;
    return github.enableAutoMerge(token.value, { nodeId: read.value.nodeId });
  },
  merge: async (pullRequest, head) => {
    const token = await github.issueToken();
    if (!token.ok) return token;
    return github.mergePullRequest(token.value, pullRequest.number, head);
  },
  close: async (pullRequest) => {
    const token = await github.issueToken();
    if (!token.ok) return token;
    return github.closePullRequest(token.value, pullRequest.number);
  },
});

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

  readMergeState: async (pullRequest) => {
    const token = await github.issueWatchToken();
    if (!token.ok) return token;
    const read = await github.pullRequestMergeState(token.value, pullRequest.number);
    return read.ok ? ok(toMergeState(read.value)) : read;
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
