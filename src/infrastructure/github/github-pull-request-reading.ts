import type { PullRequestReading } from "../../application/pull-request-reading.js";
import { ok } from "../../domain/result.js";
import { PASSING_CONCLUSIONS, summarizeChecks } from "./github-code-publication.js";
import type { GitHubRepositoryApi } from "./github-api.js";

/**
 * Reads a task's pull request for the server's watch through the Organization's GitHub App, with
 * a token that may only read pull requests and checks (ADR 0008 decision 3): merged or closed,
 * or open with the outcome of its head commit's checks, the names of those that did not pass,
 * and what people wrote on it (decision 11; the watch keeps only the listed authors' part).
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
    const self = await github.appLogin();
    if (!self.ok) return self;
    const feedback = await github.pullRequestFeedback(token.value, pullRequest.number, self.value);
    if (!feedback.ok) return feedback;
    return ok({
      state: "open",
      head: read.value.head,
      checks: summarizeChecks(runs.value),
      failedChecks: runs.value
        .filter(
          (run) => run.status === "completed" && !PASSING_CONCLUSIONS.has(run.conclusion ?? ""),
        )
        .map((run) => run.name),
      feedback: feedback.value,
    });
  },
});
