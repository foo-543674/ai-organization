import { describe, expect, it } from "vitest";
import type { TaskId } from "../../domain/ids.js";
import { err, ok } from "../../domain/result.js";
import type { CheckRun, GitHubRepositoryApi, PullRequestState } from "./github-api.js";
import { gitHubPullRequestReading } from "./github-pull-request-reading.js";

// The watch's reading of a task's pull request (ADR 0008), over a scripted GitHub API.

const head = "c".repeat(40);
const pullRequest = { number: 7, url: "https://github.example/octo/fixture/pull/7" };
const taskId = "t-1" as TaskId;
const WATCH_TOKEN = "watch-token";

const run = (name: string, status: string, conclusion: string | null): CheckRun => ({
  id: name.length,
  name,
  status,
  conclusion,
  app: "github-actions",
});

const fakeApi = (state: PullRequestState | string, runs: readonly CheckRun[] | string) => {
  const calls: string[] = [];
  const refuse = (what: string) => () => Promise.reject(new Error(`the watch must not ${what}`));
  const api: GitHubRepositoryApi = {
    issueWatchToken: () => {
      calls.push("token");
      return Promise.resolve(ok(WATCH_TOKEN));
    },
    pullRequestState: (token, number) => {
      calls.push(`state ${token} ${String(number)}`);
      return Promise.resolve(typeof state === "string" ? err(state) : ok(state));
    },
    checkRuns: (token, commit) => {
      calls.push(`checks ${token} ${commit}`);
      return Promise.resolve(typeof runs === "string" ? err(runs) : ok(runs));
    },
    issueToken: refuse("ask for a write token"),
    issueReadToken: refuse("ask for a read token"),
    findOpenPullRequest: refuse("list pull requests"),
    createPullRequest: refuse("open a pull request"),
    updatePullRequest: refuse("update a pull request"),
    checkRunAnnotations: refuse("read annotations"),
    enableAutoMerge: refuse("enable auto-merge"),
    jobLogTail: refuse("read job logs"),
  };
  return { api, calls };
};

describe("gitHubPullRequestReading", () => {
  it("reads a merged pull request as merged without reading its checks", async () => {
    const { api, calls } = fakeApi({ state: "closed", merged: true, head }, "unused");
    expect(await gitHubPullRequestReading(api).observe(taskId, pullRequest)).toEqual(
      ok({ state: "merged" }),
    );
    expect(calls).toEqual(["token", `state ${WATCH_TOKEN} 7`]);
  });

  it("reads a pull request closed without merging as closed", async () => {
    const { api } = fakeApi({ state: "closed", merged: false, head }, "unused");
    expect(await gitHubPullRequestReading(api).observe(taskId, pullRequest)).toEqual(
      ok({ state: "closed" }),
    );
  });

  it("reads an open pull request's head checks with the names of those that did not pass", async () => {
    const { api, calls } = fakeApi({ state: "open", merged: false, head }, [
      run("gates", "completed", "failure"),
      run("lint", "completed", "success"),
      run("docs", "completed", "skipped"),
      run("acceptance", "completed", "action_required"),
    ]);
    expect(await gitHubPullRequestReading(api).observe(taskId, pullRequest)).toEqual(
      ok({ state: "open", head, checks: "failure", failedChecks: ["gates", "acceptance"] }),
    );
    expect(calls).toContain(`checks ${WATCH_TOKEN} ${head}`);
  });

  it("reads checks still running as pending, naming only the completed failures", async () => {
    const { api } = fakeApi({ state: "open", merged: false, head }, [
      run("gates", "in_progress", null),
      run("lint", "completed", "failure"),
    ]);
    expect(await gitHubPullRequestReading(api).observe(taskId, pullRequest)).toEqual(
      ok({ state: "open", head, checks: "pending", failedChecks: ["lint"] }),
    );
  });

  it("reads a head without checks yet as pending", async () => {
    const { api } = fakeApi({ state: "open", merged: false, head }, []);
    expect(await gitHubPullRequestReading(api).observe(taskId, pullRequest)).toEqual(
      ok({ state: "open", head, checks: "pending", failedChecks: [] }),
    );
  });

  it("passes on GitHub's failures to read", async () => {
    expect(
      await gitHubPullRequestReading(fakeApi("502 Bad Gateway", []).api).observe(
        taskId,
        pullRequest,
      ),
    ).toEqual(err("502 Bad Gateway"));
    expect(
      await gitHubPullRequestReading(
        fakeApi({ state: "open", merged: false, head }, "403 Forbidden").api,
      ).observe(taskId, pullRequest),
    ).toEqual(err("403 Forbidden"));
  });
});
