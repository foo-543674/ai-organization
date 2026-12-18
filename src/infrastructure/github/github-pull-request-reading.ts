import type { PullRequestReading } from "../../application/pull-request-reading.js";
import { ok } from "../../domain/result.js";
import { taskBranch } from "../code/task-worktrees.js";
import { PASSING_CONCLUSIONS, summarizeChecks } from "./github-code-publication.js";
import type { GitHubRepositoryApi } from "./github-api.js";

/**
 * Reads a task's pull request for the server's watch through the Organization's GitHub App, with
 * a token that may only read pull requests and checks (ADR 0008 decision 3): merged or closed,
 * or open with the outcome of its head commit's checks, the names of those that did not pass and
 * whether it conflicts with its base branch.
 */
export const gitHubPullRequestReading = (github: GitHubRepositoryApi): PullRequestReading => ({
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
