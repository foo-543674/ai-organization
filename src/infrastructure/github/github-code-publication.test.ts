import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { TaskWork } from "../../application/code-publication.js";
import type {
  CommitMessage,
  PullRequestBody,
  PullRequestTitle,
} from "../../domain/code-change-text.js";
import type { AgentId, TaskId } from "../../domain/ids.js";
import { err, ok } from "../../domain/result.js";
import { readForbiddenContent } from "../code/published-content.js";
import { taskWorktrees } from "../code/task-worktrees.js";
import type { CheckRun, GitHubRepositoryApi, PullRequest } from "./github-api.js";
import { gitHubCodePublication, summarizeChecks } from "./github-code-publication.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const git = (args: readonly string[]) =>
  spawnSync("git", args, {
    encoding: "utf8",
    env: { PATH: process.env["PATH"], GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
  });

/** GitHub in memory: one repository, its pull requests and the check runs per commit. */
const fakeGitHub = () => {
  const state = {
    tokens: 0,
    pulls: [] as (PullRequest & { head: string; base: string; title: string; draft: boolean })[],
    autoMerged: [] as string[],
    runs: new Map<string, readonly CheckRun[]>(),
    logs: new Map<number, string>(),
    failToken: false,
    checkCalls: 0,
  };
  const api: GitHubRepositoryApi = {
    issueToken: () => {
      state.tokens += 1;
      return Promise.resolve(
        state.failToken ? err("no installation") : ok(`tok-${String(state.tokens)}`),
      );
    },
    findOpenPullRequest: (_token, branch) =>
      Promise.resolve(ok(state.pulls.find((pull) => pull.head === branch))),
    createPullRequest: (_token, request) => {
      const number = state.pulls.length + 1;
      const pull = {
        number,
        url: `https://example.test/pull/${String(number)}`,
        nodeId: `PR_${String(number)}`,
        ...request,
      };
      state.pulls.push(pull);
      return Promise.resolve(ok(pull));
    },
    enableAutoMerge: (_token, pull) => {
      state.autoMerged.push(pull.nodeId);
      return Promise.resolve(ok(undefined));
    },
    checkRuns: (_token, commit) => {
      state.checkCalls += 1;
      return Promise.resolve(ok(state.runs.get(commit) ?? []));
    },
    jobLogTail: (_token, id, max) => Promise.resolve(ok((state.logs.get(id) ?? "").slice(-max))),
  };
  return { state, api };
};

const setup = (terms = "zorblax\n") => {
  const root = mkdtempSync(join(tmpdir(), "publication-"));
  dirs.push(root);
  const upstream = join(root, "upstream");
  mkdirSync(upstream);
  git(["init", "-q", "-b", "main", upstream]);
  writeFileSync(join(upstream, "README.md"), "hello\n");
  git(["-C", upstream, "add", "-A"]);
  git([
    "-C",
    upstream,
    "-c",
    "user.name=t",
    "-c",
    "user.email=t@e.invalid",
    "commit",
    "-qm",
    "init",
  ]);
  const home = join(root, "home");
  mkdirSync(home, { mode: 0o700 });
  const termsFile = join(root, "terms");
  writeFileSync(termsFile, terms, { mode: 0o600 });
  const worktrees = taskWorktrees(
    {
      url: `file://${upstream}`,
      branch: "main",
      cloneDir: join(root, "box", "code", "repo.git"),
      worktreesDir: join(root, "box", "worktrees"),
    },
    { leftBehind: () => Promise.resolve(false), switchUser: false },
  );
  const github = fakeGitHub();
  let time = 0;
  const work: TaskWork = { taskId: "task-1" as TaskId, agentId: "agent-1" as AgentId };
  let running = true;
  const publication = gitHubCodePublication({
    worktrees,
    github: github.api,
    readerOf: (asked) =>
      running && asked.taskId === work.taskId && asked.agentId === work.agentId
        ? { uid: 61001, gid: 61001, home }
        : undefined,
    author: { name: "aiorg[bot]", email: "bot@example.invalid" },
    baseBranch: "main",
    pushesOverHttps: false,
    forbiddenContent: readForbiddenContent({ kind: "list", file: termsFile }, ["box-secret-value"]),
    checksWaitMs: 1000,
    checksPollMs: 100,
    sleep: (ms) => {
      time += ms;
      return Promise.resolve();
    },
    now: () => time,
  });
  const edit = async (file: string, text: string) => {
    const prepared = await worktrees.prepare(work.taskId);
    if (!prepared.ok) throw new Error(prepared.error.reason);
    writeFileSync(join(prepared.value.path, file), text);
  };
  return {
    upstream,
    github,
    publication,
    work,
    edit,
    termsFile,
    endRun: () => {
      running = false;
    },
  };
};

const message = (text: string) => text as CommitMessage;
const pr = (title: string, body = "") => ({
  title: title as PullRequestTitle,
  body: body as PullRequestBody,
  draft: false,
  autoMerge: true,
});

describe("gitHubCodePublication", () => {
  it("commits, pushes, opens the pull request once and reports the checks with failed logs", async () => {
    const { upstream, github, publication, work, edit } = setup();
    await edit("README.md", "hello\nfixed\n");
    const made = await publication.commit(work, message("[fix] Fix the readme"), false);
    if (!made.ok) throw new Error(JSON.stringify(made.error));
    expect(await publication.push(work)).toEqual({
      ok: true,
      value: { branch: "aiorg/task-1", commit: made.value.commit },
    });
    expect(git(["-C", upstream, "rev-parse", "aiorg/task-1"]).stdout.trim()).toBe(
      made.value.commit,
    );

    const opened = await publication.openPullRequest(work, pr("Fix the readme", "Body"));
    expect(opened).toEqual({
      ok: true,
      value: {
        number: 1,
        url: "https://example.test/pull/1",
        created: true,
        autoMerge: { kind: "enabled" },
      },
    });
    expect(github.state.pulls[0]).toMatchObject({ head: "aiorg/task-1", base: "main" });
    expect(await publication.openPullRequest(work, pr("Again"))).toMatchObject({
      ok: true,
      value: { number: 1, created: false },
    });
    expect(github.state.pulls).toHaveLength(1);

    github.state.runs.set(made.value.commit, [
      { id: 7, name: "gates", status: "completed", conclusion: "failure", app: "github-actions" },
      { id: 8, name: "lint", status: "completed", conclusion: "success", app: "github-actions" },
    ]);
    github.state.logs.set(7, "...\nREADME.md: expected a title\n");
    expect(await publication.readChecks(work)).toEqual({
      ok: true,
      value: {
        commit: made.value.commit,
        state: "failure",
        checks: [
          {
            name: "gates",
            status: "completed",
            conclusion: "failure",
            logTail: "...\nREADME.md: expected a title\n",
          },
          { name: "lint", status: "completed", conclusion: "success" },
        ],
      },
    });
  });

  it("waits for pending checks only as long as configured", async () => {
    const { github, publication, work, edit } = setup();
    await edit("a.txt", "a\n");
    const made = await publication.commit(work, message("m"), false);
    if (!made.ok) throw new Error("commit failed");
    await publication.push(work);
    github.state.runs.set(made.value.commit, [
      { id: 1, name: "gates", status: "in_progress", conclusion: null, app: "github-actions" },
    ]);
    expect(await publication.readChecks(work)).toMatchObject({
      ok: true,
      value: { state: "pending" },
    });
    // 1000 ms of waiting, a look every 100 ms (at 0, 100, ..., 1000).
    expect(github.state.checkCalls).toBe(11);
  });

  it("stops waiting for pending checks once the caller has left (F-0003)", async () => {
    const { github, publication, work, edit } = setup();
    await edit("a.txt", "a\n");
    const made = await publication.commit(work, message("m"), false);
    if (!made.ok) throw new Error("commit failed");
    await publication.push(work);
    github.state.runs.set(made.value.commit, [
      { id: 1, name: "gates", status: "queued", conclusion: null, app: "github-actions" },
    ]);
    const left = new AbortController();
    left.abort();
    expect(await publication.readChecks(work, left.signal)).toMatchObject({
      ok: true,
      value: { state: "pending" },
    });
    expect(github.state.checkCalls).toBe(1);
  });

  it("refuses a push whose commits carry a business term or a box secret, naming only where", async () => {
    const { upstream, publication, work, edit } = setup();
    await edit("notes.txt", "about Zorblax\ntoken box-secret-value\n");
    await publication.commit(work, message("[docs] Add notes"), false);
    const pushed = await publication.push(work);
    expect(pushed).toEqual({
      ok: false,
      error: {
        kind: "content-refused",
        findings: [
          { what: "business-term", where: expect.stringMatching(/ notes\.txt:1$/) as unknown },
          { what: "secret", where: expect.stringMatching(/ notes\.txt:2$/) as unknown },
        ],
      },
    });
    expect(JSON.stringify(pushed)).not.toContain("Zorblax");
    expect(JSON.stringify(pushed)).not.toContain("box-secret-value");
    expect(git(["-C", upstream, "rev-parse", "--verify", "-q", "aiorg/task-1"]).status).not.toBe(0);
    // Fixing the file and replacing the unpushed commit lets the push through.
    await edit("notes.txt", "about the unit\n");
    expect(await publication.commit(work, message("[docs] Add notes"), true)).toMatchObject({
      ok: true,
    });
    expect(await publication.push(work)).toMatchObject({ ok: true });
  });

  it("refuses a pull request whose title or body carries a business term", async () => {
    const { publication, work, edit } = setup();
    await edit("a.txt", "a\n");
    await publication.commit(work, message("m"), false);
    await publication.push(work);
    expect(await publication.openPullRequest(work, pr("ok", "for ZORBLAX"))).toEqual({
      ok: false,
      error: {
        kind: "content-refused",
        findings: [{ what: "business-term", where: "pull request body" }],
      },
    });
  });

  it("publishes nothing when the term list cannot be read", async () => {
    const { publication, work, edit, termsFile } = setup();
    await edit("a.txt", "a\n");
    await publication.commit(work, message("m"), false);
    rmSync(termsFile);
    expect(await publication.push(work)).toMatchObject({
      ok: false,
      error: { kind: "content-check-unavailable" },
    });
  });

  it("refuses a pull request or checks before anything was pushed", async () => {
    const { publication, work } = setup();
    expect(await publication.openPullRequest(work, pr("t"))).toEqual({
      ok: false,
      error: { kind: "not-pushed" },
    });
    expect(await publication.readChecks(work)).toEqual({
      ok: false,
      error: { kind: "not-pushed" },
    });
  });

  it("commits only for the run the worktree is lent to", async () => {
    const { publication, work, edit, endRun } = setup();
    await edit("a.txt", "a\n");
    endRun();
    expect(await publication.commit(work, message("m"), false)).toEqual({
      ok: false,
      error: { kind: "run-not-found" },
    });
  });

  it("reports a token that cannot be issued", async () => {
    const { github, publication, work, edit } = setup();
    await edit("a.txt", "a\n");
    await publication.commit(work, message("m"), false);
    await publication.push(work);
    github.state.failToken = true;
    expect(await publication.openPullRequest(work, pr("t"))).toEqual({
      ok: false,
      error: { kind: "github-failed", reason: "no installation" },
    });
  });
});

describe("summarizeChecks", () => {
  const run = (status: string, conclusion: string | null): CheckRun => ({
    id: 1,
    name: "c",
    status,
    conclusion,
    app: undefined,
  });

  it.each([
    [[], "pending"],
    [[run("queued", null)], "pending"],
    [[run("completed", "success"), run("in_progress", null)], "pending"],
    [
      [run("completed", "success"), run("completed", "skipped"), run("completed", "neutral")],
      "success",
    ],
    [[run("completed", "success"), run("completed", "cancelled")], "failure"],
    [[run("completed", "timed_out")], "failure"],
  ] as const)("summarizes %j as %s", (runs, state) => {
    expect(summarizeChecks(runs)).toBe(state);
  });
});
