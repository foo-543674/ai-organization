import { describe, expect, it } from "vitest";
import type { TaskId } from "../../domain/ids.js";
import { NO_FEEDBACK, type PullRequestFeedback } from "../../domain/pull-request-feedback.js";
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

const fakeApi = (
  state: PullRequestState | string,
  runs: readonly CheckRun[] | string,
  feedback: PullRequestFeedback | string = NO_FEEDBACK,
) => {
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
    appLogin: () => {
      calls.push("app");
      return Promise.resolve(ok("aiorg[bot]"));
    },
    pullRequestFeedback: (token, number, self) => {
      calls.push(`feedback ${token} ${String(number)} ${self}`);
      return Promise.resolve(typeof feedback === "string" ? err(feedback) : ok(feedback));
    },
    replyToReviewThread: refuse("reply"),
    resolveReviewThread: refuse("resolve a thread"),
    commentOnPullRequest: refuse("comment"),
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
      ok({
        state: "open",
        head,
        checks: "failure",
        failedChecks: ["gates", "acceptance"],
        feedback: NO_FEEDBACK,
      }),
    );
    expect(calls).toContain(`checks ${WATCH_TOKEN} ${head}`);
  });

  it("reads checks still running as pending, naming only the completed failures", async () => {
    const { api } = fakeApi({ state: "open", merged: false, head }, [
      run("gates", "in_progress", null),
      run("lint", "completed", "failure"),
    ]);
    expect(await gitHubPullRequestReading(api).observe(taskId, pullRequest)).toEqual(
      ok({ state: "open", head, checks: "pending", failedChecks: ["lint"], feedback: NO_FEEDBACK }),
    );
  });

  it("reads a head without checks yet as pending", async () => {
    const { api } = fakeApi({ state: "open", merged: false, head }, []);
    expect(await gitHubPullRequestReading(api).observe(taskId, pullRequest)).toEqual(
      ok({ state: "open", head, checks: "pending", failedChecks: [], feedback: NO_FEEDBACK }),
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
    expect(
      await gitHubPullRequestReading(
        fakeApi({ state: "open", merged: false, head }, [], "feedback unreadable").api,
      ).observe(taskId, pullRequest),
    ).toEqual(err("feedback unreadable"));
  });

  it("reads the feedback of an open pull request with the watch token, marking the App's own", async () => {
    const feedback: PullRequestFeedback = {
      threads: [],
      comments: [
        { id: "comment-1", author: "owner", bySelf: false, url: "u", body: "Fix the docs." },
      ],
    };
    const { api, calls } = fakeApi({ state: "open", merged: false, head }, [], feedback);
    const observed = await gitHubPullRequestReading(api).observe(taskId, pullRequest);
    expect(observed).toMatchObject(ok({ state: "open", feedback }));
    expect(calls).toContain(`feedback ${WATCH_TOKEN} 7 aiorg[bot]`);
  });

  it("reads nothing written on the pull request when no comment authors are listed", async () => {
    const { api, calls } = fakeApi(
      { state: "open", merged: false, head },
      [],
      "feedback unreadable",
    );
    expect(
      await gitHubPullRequestReading(api, { readsFeedback: false }).observe(taskId, pullRequest),
    ).toEqual(ok({ state: "open", head, checks: "pending", failedChecks: [] }));
    expect(calls.some((call) => call.startsWith("feedback"))).toBe(false);
  });
});
