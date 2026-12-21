import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { TaskWork } from "../../application/code-publication.js";
import type {
  CommentReplyText,
  CommitMessage,
  PullRequestBody,
  PullRequestTitle,
} from "../../domain/code-change-text.js";
import type { AgentId, TaskId } from "../../domain/ids.js";
import { err, ok, type Result } from "../../domain/result.js";
import { readForbiddenContent } from "../code/published-content.js";
import type { BusinessTermsCheck } from "../config/read-config.js";
import { taskWorktrees } from "../code/task-worktrees.js";
import type { CheckRun, GitHubRepositoryApi, PullRequest } from "./github-api.js";
import {
  CHECK_ANNOTATIONS_MAX,
  CHECK_OUTPUTS_MAX,
  CHECK_OUTPUT_SUMMARY_CHARS,
  gitHubCodePublication,
  SHOWN_BODY_CHARS,
  SHOWN_TITLE_CHARS,
  summarizeChecks,
} from "./github-code-publication.js";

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
    annotationCalls: [] as number[],
    pulls: [] as (PullRequest & {
      head: string;
      base: string;
      title: string;
      body: string;
      draft: boolean;
    })[],
    autoMerged: [] as string[],
    /** The repository's auto-merge setting, or GitHub's refusal to tell it (ADR 0009). */
    autoMergeAllowed: ok(true) as Result<boolean, string>,
    /** How often the setting was read. */
    autoMergeReads: 0,
    runs: new Map<string, readonly CheckRun[]>(),
    logs: new Map<number, string>(),
    failToken: false,
    /** The list answers pull requests without their title and body. */
    listWithoutText: false,
    checkCalls: 0,
    /** Per issued token, whether it was asked to change workflows. */
    workflowTokens: [] as boolean[],
    /** Review threads by id: the pull request they are on and their comments' authors. */
    threads: new Map<string, { pull: number; authors: string[] }>(),
    replies: [] as string[],
    resolved: [] as string[],
    conversation: [] as string[],
  };
  const api: GitHubRepositoryApi = {
    issueToken: (options) => {
      state.tokens += 1;
      state.workflowTokens.push(options?.workflows === true);
      return Promise.resolve(
        state.failToken ? err("no installation") : ok(`tok-${String(state.tokens)}`),
      );
    },
    // Publication never clones or fetches; worktrees ask for read tokens (see main.ts).
    issueReadToken: () => Promise.reject(new Error("publication must not ask for a read token")),
    // The watch reads pull requests on its own (github-pull-request-reading.ts).
    issueWatchToken: () => Promise.reject(new Error("publication must not ask for a watch token")),
    pullRequestState: () => Promise.reject(new Error("publication must not read the state")),
    findOpenPullRequest: (_token, branch) => {
      const found = state.pulls.find((pull) => pull.head === branch);
      if (found === undefined || !state.listWithoutText) return Promise.resolve(ok(found));
      const { number, url, nodeId } = found;
      return Promise.resolve(ok({ number, url, nodeId }));
    },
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
    updatePullRequest: (_token, number, { title, body }) => {
      const pull = state.pulls.find((item) => item.number === number);
      if (pull === undefined) return Promise.resolve(err("missing"));
      pull.title = title;
      pull.body = body;
      return Promise.resolve(ok(pull));
    },
    checkRunAnnotations: (_token, id, max) => {
      state.annotationCalls.push(id);
      expect(max).toBe(CHECK_ANNOTATIONS_MAX);
      const annotation = { path: "file", level: "failure", message: "bad" };
      const items = Array.from({ length: max + 1 }, () => annotation);
      return Promise.resolve(id === 3 ? err("offline") : ok(items));
    },
    autoMergeAllowed: () => {
      state.autoMergeReads += 1;
      return Promise.resolve(state.autoMergeAllowed);
    },
    enableAutoMerge: (_token, pull) => {
      state.autoMerged.push(pull.nodeId);
      return Promise.resolve(ok(undefined));
    },
    // The watch reserves, merges and closes (github-pull-request-reading.ts).
    pullRequestMergeState: () => Promise.reject(new Error("publication must not read merge state")),
    mergePullRequest: () => Promise.reject(new Error("publication must not merge")),
    closePullRequest: () => Promise.reject(new Error("publication must not close")),
    checkRuns: (_token, commit) => {
      state.checkCalls += 1;
      return Promise.resolve(ok(state.runs.get(commit) ?? []));
    },
    jobLogTail: (_token, id, max) => Promise.resolve(ok((state.logs.get(id) ?? "").slice(-max))),
    // The watch reads the comments and the authors' access (github-pull-request-reading.ts).
    pullRequestDiscussion: () => Promise.reject(new Error("publication must not read comments")),
    writeAccessOf: () => Promise.reject(new Error("publication must not read permissions")),
    reviewThreadPullRequest: (_token, id) => Promise.resolve(ok(state.threads.get(id)?.pull)),
    replyInThread: (_token, id, body) => {
      const thread = state.threads.get(id);
      if (thread === undefined) return Promise.resolve(err("no thread"));
      thread.authors.push("aiorg[bot]");
      state.replies.push(`${id} ${body}`);
      const replyId = 900 + state.replies.length;
      return Promise.resolve(
        ok({
          id: replyId,
          url: `https://example.test/pull/${String(thread.pull)}#discussion_r${String(replyId)}`,
          author: { login: "aiorg[bot]", id: 9 },
          threadAuthors: thread.authors.map((login) => ({ login })),
        }),
      );
    },
    resolveThread: (_token, id) => {
      state.resolved.push(id);
      return Promise.resolve(ok(undefined));
    },
    addConversationComment: (_token, number, body) => {
      state.conversation.push(`${String(number)} ${body}`);
      const id = 800 + state.conversation.length;
      return Promise.resolve(
        ok({ id, url: `https://example.test/pull/${String(number)}#issuecomment-${String(id)}` }),
      );
    },
  };
  return { state, api };
};

/**
 * With `pushesOverHttps`, pushes ask for a token (git ignores its header on file:// remotes).
 * With `termsCheck` "off", the server looks for no business terms (DR-0024), only secrets.
 */
const setup = (
  terms = "zorblax\n",
  pushesOverHttps = false,
  termsCheck: "list" | "off" = "list",
) => {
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
  const businessTerms: BusinessTermsCheck =
    termsCheck === "off" ? { kind: "off" } : { kind: "list", file: termsFile };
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
    pushesOverHttps,
    forbiddenContent: readForbiddenContent(businessTerms, ["box-secret-value"]),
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
    mkdirSync(dirname(join(prepared.value.path, file)), { recursive: true });
    writeFileSync(join(prepared.value.path, file), text);
  };
  const remove = async (file: string) => {
    const prepared = await worktrees.prepare(work.taskId);
    if (!prepared.ok) throw new Error(prepared.error.reason);
    rmSync(join(prepared.value.path, file));
  };
  const link = async (file: string, target: string) => {
    const prepared = await worktrees.prepare(work.taskId);
    if (!prepared.ok) throw new Error(prepared.error.reason);
    mkdirSync(dirname(join(prepared.value.path, file)), { recursive: true });
    symlinkSync(target, join(prepared.value.path, file));
  };
  return {
    upstream,
    github,
    publication,
    work,
    edit,
    remove,
    link,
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
});

describe("gitHubCodePublication", () => {
  it("reads only the task branch's open pull request without checking terms", async () => {
    const { publication, work, github, termsFile } = setup();
    rmSync(termsFile);
    const request = { title: "Fix", body: "Why", draft: false, base: "main" };
    await github.api.createPullRequest("tok", { ...request, head: "other" });
    expect(await publication.readPullRequest(work)).toEqual({
      ok: false,
      error: { kind: "pull-request-not-found" },
    });
    await github.api.createPullRequest("tok", { ...request, head: "aiorg/task-1" });
    expect(await publication.readPullRequest(work)).toEqual({
      ok: true,
      value: { number: 2, url: "https://example.test/pull/2", title: "Fix", body: "Why" },
    });
  });

  it("reserves auto-merge only where the repository allows it, never for a draft (ADR 0009)", async () => {
    const opened = async (setting: Result<boolean, string>, draft: boolean) => {
      const { publication, work, github, edit } = setup();
      github.state.autoMergeAllowed = setting;
      await edit("README.md", "hello\nfixed\n");
      await publication.commit(work, message("[fix] Fix the readme"), false);
      await publication.push(work);
      const result = await publication.openPullRequest(work, { ...pr("Fix"), draft });
      return { result, reserved: github.state.autoMerged, reads: github.state.autoMergeReads };
    };
    const reserved = await opened(ok(true), false);
    expect(reserved.result).toMatchObject({ ok: true, value: { autoMerge: { kind: "enabled" } } });
    expect(reserved.reserved).toHaveLength(1);
    const notAllowed = await opened(ok(false), false);
    expect(notAllowed.result).toMatchObject({
      ok: true,
      value: { autoMerge: { kind: "not-reserved", why: "not-allowed" } },
    });
    expect(notAllowed.reserved).toEqual([]);
    const draft = await opened(ok(true), true);
    expect(draft.result).toMatchObject({
      ok: true,
      value: { autoMerge: { kind: "not-reserved", why: "draft" } },
    });
    expect(draft.reserved).toEqual([]);
    expect(draft.reads).toBe(0);
  });

  it("opens the pull request all the same when the setting cannot be read, as a failed reservation", async () => {
    const { publication, work, github, edit } = setup();
    github.state.autoMergeAllowed = err("the GitHub App may need the Contents: write permission");
    await edit("README.md", "hello\nfixed\n");
    await publication.commit(work, message("[fix] Fix the readme"), false);
    await publication.push(work);
    expect(await publication.openPullRequest(work, pr("Fix"))).toMatchObject({
      ok: true,
      value: {
        created: true,
        autoMerge: {
          kind: "failed",
          reason: "the GitHub App may need the Contents: write permission",
        },
      },
    });
    expect(github.state.autoMerged).toEqual([]);
  });

  it("shows both fields in full at the update limits", async () => {
    const { publication, work, github } = setup();
    const title = "t".repeat(SHOWN_TITLE_CHARS);
    const body = "b".repeat(SHOWN_BODY_CHARS);
    await github.api.createPullRequest("tok", {
      title,
      body,
      draft: false,
      base: "main",
      head: "aiorg/task-1",
    });
    expect(await publication.readPullRequest(work)).toStrictEqual({
      ok: true,
      value: { number: 1, url: "https://example.test/pull/1", title, body },
    });
  });

  it("keeps the start of each field and counts the characters dropped", async () => {
    const { publication, work, github } = setup();
    const title = "t".repeat(SHOWN_TITLE_CHARS);
    const body = "b".repeat(SHOWN_BODY_CHARS);
    await github.api.createPullRequest("tok", {
      title: title + "!",
      body: body + "end",
      draft: false,
      base: "main",
      head: "aiorg/task-1",
    });
    expect(await publication.readPullRequest(work)).toMatchObject({
      ok: true,
      value: { title, body, titleCut: 1, bodyCut: 3 },
    });
  });

  it("counts the body's length with line breaks as the update reads them", async () => {
    const { publication, work, github } = setup();
    // Edited on github.com, a body comes back with CRLF; the update would read it as LF.
    const lines = "b\r\n".repeat(SHOWN_BODY_CHARS / 2);
    await github.api.createPullRequest("tok", {
      title: "Fix",
      body: lines,
      draft: false,
      base: "main",
      head: "aiorg/task-1",
    });
    expect(await publication.readPullRequest(work)).toStrictEqual({
      ok: true,
      value: {
        number: 1,
        url: "https://example.test/pull/1",
        title: "Fix",
        body: "b\n".repeat(SHOWN_BODY_CHARS / 2),
      },
    });
  });

  it("refuses to show a listed pull request without its text but still updates it", async () => {
    const { publication, work, github } = setup();
    await github.api.createPullRequest("tok", {
      title: "Fix",
      body: "Why",
      draft: false,
      base: "main",
      head: "aiorg/task-1",
    });
    github.state.listWithoutText = true;
    expect(await publication.readPullRequest(work)).toEqual({
      ok: false,
      error: {
        kind: "github-failed",
        reason: "listing the branch's pull requests: the answer has no title or body",
      },
    });
    expect(await publication.updatePullRequest(work, pr("Fixed", "Because"))).toEqual({
      ok: true,
      value: { number: 1, url: "https://example.test/pull/1" },
    });
  });

  it("reports a GitHub failure when reading the pull request", async () => {
    const { publication, work, github } = setup();
    github.state.failToken = true;
    expect(await publication.readPullRequest(work)).toEqual({
      ok: false,
      error: { kind: "github-failed", reason: "no installation" },
    });
  });

  it("checks both update fields before calling GitHub and fails closed without terms", async () => {
    const { publication, work, github, termsFile } = setup();
    for (const change of [pr("Zorblax"), pr("Title", "zorblax")]) {
      expect(await publication.updatePullRequest(work, change)).toMatchObject({
        ok: false,
        error: { kind: "content-refused" },
      });
    }
    rmSync(termsFile);
    expect(await publication.updatePullRequest(work, pr("Title"))).toMatchObject({
      ok: false,
      error: { kind: "content-check-unavailable" },
    });
    expect(github.state.tokens).toBe(0);
  });

  it("updates only the task branch's open pull request without requiring a push", async () => {
    const { publication, work, github } = setup();
    const request = { title: "Old", body: "", draft: false, base: "main" };
    await github.api.createPullRequest("tok", { ...request, head: "other" });
    const update = pr("New", "Why");
    expect(await publication.updatePullRequest(work, update)).toEqual({
      ok: false,
      error: { kind: "pull-request-not-found" },
    });
    await github.api.createPullRequest("tok", { ...request, head: "aiorg/task-1" });
    expect(await publication.updatePullRequest(work, update)).toEqual({
      ok: true,
      value: { number: 2, url: "https://example.test/pull/2" },
    });
    expect(github.state.pulls[0]?.title).toBe("Old");
    expect(github.state.pulls[1]).toMatchObject({ title: "New", body: "Why" });
  });

  it("limits failed check outputs and keeps reports when annotations fail", async () => {
    const { publication, work, github, edit } = setup();
    await edit("README.md", "new");
    await publication.commit(work, message("Edit"), false);
    const pushed = await publication.push(work);
    if (!pushed.ok) throw new Error("push failed");
    const summary = "s".repeat(CHECK_OUTPUT_SUMMARY_CHARS);
    const run = { name: "test", status: "completed", conclusion: "failure", app: "other" };
    const output = { summary, annotationsCount: 1 };
    github.state.runs.set(pushed.value.commit, [
      { ...run, id: 0, conclusion: "success", output },
      { ...run, id: 1, output: { summary, annotationsCount: 0 } },
      { ...run, id: 2, output: { ...output, summary: summary + "x" } },
      { ...run, id: 3, app: "github-actions", output },
      ...Array.from({ length: CHECK_OUTPUTS_MAX - 2 }, (_, i) => ({
        ...run,
        id: i + 4,
        output: { title: "Title", annotationsCount: 0 },
      })),
    ]);
    github.state.logs.set(3, "job log");
    const report = await publication.readChecks(work);
    if (!report.ok) throw new Error("checks failed");
    const outputs = report.value.checks.map((check) => check.output);
    expect(outputs[0]).toBeUndefined();
    expect(outputs[1]).toEqual({ summary, annotations: [] });
    expect(outputs[2]?.summary).toBe(`${summary}\n[cut: 1 more characters]`);
    expect(outputs[2]?.annotations).toHaveLength(CHECK_ANNOTATIONS_MAX);
    expect(report.value.checks[3]?.logTail).toBe("job log");
    expect(outputs[3]).toEqual({ summary, annotations: [], annotationsUnavailable: "offline" });
    expect(outputs[CHECK_OUTPUTS_MAX]?.title).toBe("Title");
    expect(outputs.at(-1)).toBeUndefined();
    expect(github.state.annotationCalls).toEqual([2, 3]);
  });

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

describe("gitHubCodePublication with workflow changes (ADR 0007)", () => {
  const deploy = [
    "on: push",
    "jobs:",
    "  deploy:",
    "    runs-on: ubuntu-latest",
    "    steps:",
    "      - run: ./deploy",
    "        env:",
    "          TOKEN: ${{ secrets.DEPLOY_TOKEN }}",
    "",
  ].join("\n");
  const readOnly = "on: push\njobs:\n  gates:\n    runs-on: ubuntu-latest\n";
  const remoteHead = (upstream: string) =>
    git(["-C", upstream, "rev-parse", "--verify", "-q", "aiorg/task-1"]).stdout.trim();

  const held = async (setupResult: ReturnType<typeof setup>) => {
    const pushed = await setupResult.publication.push(setupResult.work);
    if (pushed.ok || pushed.error.kind !== "workflow-needs-approval")
      throw new Error(`expected a held push: ${JSON.stringify(pushed)}`);
    return pushed.error;
  };

  it("holds a workflow that reaches secrets, naming the file, line and term", async () => {
    const s = setup();
    await s.edit(".github/workflows/deploy.yml", deploy);
    const made = await s.publication.commit(s.work, message("[ci] Deploy"), false);
    if (!made.ok) throw new Error("commit failed");
    const { commits, findings } = await held(s);
    expect(commits).toEqual({ head: made.value.commit, base: made.value.parent });
    expect(findings).toEqual([
      {
        kind: "term",
        path: ".github/workflows/deploy.yml",
        line: 8,
        term: "secrets",
        text: "TOKEN: ${{ secrets.DEPLOY_TOKEN }}",
      },
    ]);
    expect(remoteHead(s.upstream)).toBe("");
  });

  it("pushes exactly the approved commits, and reports them pushed if asked again", async () => {
    const s = setup();
    await s.edit(".github/workflows/deploy.yml", deploy);
    await s.publication.commit(s.work, message("[ci] Deploy"), false);
    const { commits } = await held(s);
    const pushed = await s.publication.push(s.work, commits);
    expect(pushed).toEqual({ ok: true, value: { branch: "aiorg/task-1", commit: commits.head } });
    expect(remoteHead(s.upstream)).toBe(commits.head);
    expect(await s.publication.push(s.work, commits)).toEqual(pushed);
  });

  it("refuses approved commits once the task's commits moved on", async () => {
    const s = setup();
    await s.edit(".github/workflows/deploy.yml", deploy);
    await s.publication.commit(s.work, message("[ci] Deploy"), false);
    const { commits } = await held(s);
    await s.edit("README.md", "hello\nmore\n");
    await s.publication.commit(s.work, message("[docs] More"), false);
    expect(await s.publication.push(s.work, commits)).toEqual({
      ok: false,
      error: { kind: "changed-since-approval" },
    });
    expect(remoteHead(s.upstream)).toBe("");
  });

  it("pushes a workflow change that reaches no secret at once", async () => {
    const s = setup();
    await s.edit(".github/workflows/gates.yml", readOnly);
    await s.publication.commit(s.work, message("[ci] Gates"), false);
    expect(await s.publication.push(s.work)).toMatchObject({ ok: true });
  });

  it("does not look at workflows a push leaves unchanged, nor at deleted ones, but asks the permission to delete one", async () => {
    const s = setup("zorblax\n", true);
    await s.edit(".github/workflows/deploy.yml", deploy);
    await s.publication.commit(s.work, message("[ci] Deploy"), false);
    await s.publication.push(s.work, (await held(s)).commits);
    await s.edit("README.md", "hello\nagain\n");
    await s.publication.commit(s.work, message("[docs] Again"), false);
    expect(await s.publication.push(s.work)).toMatchObject({ ok: true });
    await s.remove(".github/workflows/deploy.yml");
    await s.publication.commit(s.work, message("[ci] Drop deploy"), false);
    expect(await s.publication.push(s.work)).toMatchObject({ ok: true });
    // GitHub sees removing a workflow as changing workflows too.
    expect(s.github.state.workflowTokens).toEqual([true, false, true]);
  });

  it("reads the whole job a changed line is in, not only the changed line", async () => {
    const s = setup();
    await s.edit(".github/workflows/deploy.yml", deploy);
    await s.publication.commit(s.work, message("[ci] Deploy"), false);
    await s.publication.push(s.work, (await held(s)).commits);
    await s.edit(".github/workflows/deploy.yml", deploy.replace("./deploy", "./deploy --fast"));
    await s.publication.commit(s.work, message("[ci] Faster"), false);
    expect((await held(s)).findings).toMatchObject([{ line: 8, term: "secrets" }]);
  });

  it("pushes a change to a job without secrets beside one with them, and holds the rest (DR-0022 B)", async () => {
    const s = setup();
    const ci = [
      "on: push",
      "jobs:",
      "  gates:",
      "    runs-on: ubuntu-latest",
      "    steps:",
      "      - run: ./dev check push",
      "  release:",
      "    if: github.ref == 'refs/heads/main'",
      "    environment: production",
      "    steps:",
      "      - run: ./release",
      "",
    ].join("\n");
    await s.edit(".github/workflows/ci.yml", ci);
    await s.publication.commit(s.work, message("[ci] Add CI"), false);
    // A new file is read whole.
    await s.publication.push(s.work, (await held(s)).commits);
    const gatesChanged = ci.replace("./dev check push", "./dev check push --fast");
    await s.edit(".github/workflows/ci.yml", gatesChanged);
    await s.publication.commit(s.work, message("[ci] Faster gates"), false);
    expect(await s.publication.push(s.work)).toMatchObject({ ok: true });
    // Removing the release job's guard changes that job: the lines around the removal count.
    await s.edit(
      ".github/workflows/ci.yml",
      gatesChanged.replace("    if: github.ref == 'refs/heads/main'\n", ""),
    );
    await s.publication.commit(s.work, message("[ci] Release anywhere"), false);
    expect((await held(s)).findings).toMatchObject([{ line: 8, term: "environment" }]);
  });

  it("holds a file moved into the workflows directory", async () => {
    const s = setup();
    await s.edit("notes/deploy.yml", deploy);
    await s.publication.commit(s.work, message("[docs] Draft"), false);
    expect(await s.publication.push(s.work)).toMatchObject({ ok: true });
    await s.remove("notes/deploy.yml");
    await s.edit(".github/workflows/deploy.yml", deploy);
    await s.publication.commit(s.work, message("[ci] Move"), false);
    expect((await held(s)).findings).toMatchObject([
      { path: ".github/workflows/deploy.yml", term: "secrets" },
    ]);
  });

  it("holds a composite action and a symlink among the workflows", async () => {
    const s = setup();
    await s.edit(
      ".github/actions/release/action.yml",
      "runs:\n  using: composite\n  steps:\n    - run: echo ${{ inputs.token }}\n      shell: bash\npermissions: write-all\n",
    );
    await s.link(".github/workflows/linked.yml", "../../README.md");
    await s.publication.commit(s.work, message("[ci] Release"), false);
    expect((await held(s)).findings).toEqual([
      expect.objectContaining({
        path: ".github/actions/release/action.yml",
        line: 6,
        term: "write",
      }),
      { kind: "not-a-file", path: ".github/workflows/linked.yml" },
    ]);
  });

  it("checks business terms before workflows, so refused content never reaches the owner", async () => {
    const s = setup();
    await s.edit(".github/workflows/deploy.yml", `${deploy}# zorblax\n`);
    await s.publication.commit(s.work, message("[ci] Deploy"), false);
    expect(await s.publication.push(s.work)).toMatchObject({
      ok: false,
      error: { kind: "content-refused" },
    });
  });

  it("still holds a workflow that reaches secrets when the business-term check is off (DR-0024)", async () => {
    const s = setup("zorblax\n", false, "off");
    // With the check off a business term passes, so this commit would be refused only by a list.
    await s.edit(".github/workflows/deploy.yml", `${deploy}# zorblax\n`);
    await s.publication.commit(s.work, message("[ci] Deploy"), false);
    const { findings } = await held(s);
    expect(findings).toMatchObject([
      { path: ".github/workflows/deploy.yml", line: 8, term: "secrets" },
    ]);
    expect(remoteHead(s.upstream)).toBe("");
  });

  it("still refuses a secret value when the business-term check is off (DR-0024)", async () => {
    const s = setup("zorblax\n", false, "off");
    await s.edit("README.md", "hello\nzorblax box-secret-value\n");
    await s.publication.commit(s.work, message("[docs] Leak"), false);
    expect(await s.publication.push(s.work)).toMatchObject({
      ok: false,
      error: { kind: "content-refused", findings: [{ what: "secret" }] },
    });
    expect(remoteHead(s.upstream)).toBe("");
  });

  it("asks for a token that may change workflows only for pushes that change them", async () => {
    const s = setup("zorblax\n", true);
    await s.edit("README.md", "hello\nplain\n");
    await s.publication.commit(s.work, message("[docs] Plain"), false);
    expect(await s.publication.push(s.work)).toMatchObject({ ok: true });
    await s.edit(".github/workflows/gates.yml", readOnly);
    await s.publication.commit(s.work, message("[ci] Gates"), false);
    expect(await s.publication.push(s.work)).toMatchObject({ ok: true });
    // An action outside .github/workflows is looked at, but GitHub asks no permission for it.
    await s.edit(".github/actions/setup/action.yml", "runs:\n  using: composite\n");
    await s.publication.commit(s.work, message("[ci] Setup"), false);
    expect(await s.publication.push(s.work)).toMatchObject({ ok: true });
    await s.edit(".github/workflows/deploy.yml", deploy);
    await s.publication.commit(s.work, message("[ci] Deploy"), false);
    expect(await s.publication.push(s.work, (await held(s)).commits)).toMatchObject({ ok: true });
    expect(s.github.state.workflowTokens).toEqual([false, true, false, true]);
  });

  it("asks for a token that may change workflows for a merge bringing main's workflow, without holding it", async () => {
    const s = setup("zorblax\n", true);
    await s.edit("README.md", "hello\nmine\n");
    await s.publication.commit(s.work, message("[docs] Mine"), false);
    expect(await s.publication.push(s.work)).toMatchObject({ ok: true });
    // main gets a workflow that reads a secret: public there, so not the owner's to approve.
    mkdirSync(join(s.upstream, ".github", "workflows"), { recursive: true });
    writeFileSync(join(s.upstream, ".github", "workflows", "deploy.yml"), deploy);
    git(["-C", s.upstream, "add", "-A"]);
    git([
      "-C",
      s.upstream,
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@e.invalid",
      "commit",
      "-qm",
      "d",
    ]);
    expect(await s.publication.updateBranch(s.work)).toMatchObject({
      ok: true,
      value: { kind: "merged", conflicts: [] },
    });
    expect(await s.publication.push(s.work)).toMatchObject({ ok: true });
    expect(s.github.state.workflowTokens).toEqual([false, true]);
  });

  it("checks the content again when pushing approved commits", async () => {
    const s = setup();
    await s.edit(".github/workflows/deploy.yml", `${deploy}# later-term\n`);
    await s.publication.commit(s.work, message("[ci] Deploy"), false);
    const { commits } = await held(s);
    writeFileSync(s.termsFile, "later-term\n");
    expect(await s.publication.push(s.work, commits)).toMatchObject({
      ok: false,
      error: { kind: "content-refused" },
    });
    expect(remoteHead(s.upstream)).toBe("");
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

describe("gitHubCodePublication replies (ADR 0008 decision 7)", () => {
  const pull = { number: 7, url: "https://example.test/pull/7" };
  const reply = (text: string) => text as CommentReplyText;

  it("replies in a thread of the task's pull request and answers who wrote in it", async () => {
    const { publication, work, github } = setup();
    github.state.threads.set("T1", { pull: 7, authors: ["reviewer[bot]"] });
    expect(await publication.replyInThread(work, pull, "T1", reply("Fixed in abc1234."))).toEqual(
      ok({
        url: "https://example.test/pull/7#discussion_r901",
        key: "thread-comment:901",
        authors: [{ login: "reviewer[bot]" }, { login: "aiorg[bot]" }],
        self: { login: "aiorg[bot]", id: 9 },
      }),
    );
    expect(github.state.replies).toEqual(["T1 Fixed in abc1234."]);
    expect(await publication.resolveThread(work, "T1")).toEqual(ok(undefined));
    expect(github.state.resolved).toEqual(["T1"]);
  });

  it("refuses a thread of another pull request, or none, before writing", async () => {
    const { publication, work, github } = setup();
    github.state.threads.set("T2", { pull: 8, authors: ["reviewer[bot]"] });
    for (const id of ["T2", "T3"])
      expect(await publication.replyInThread(work, pull, id, reply("ok"))).toEqual(
        err({ kind: "comment-not-found" }),
      );
    expect(github.state.replies).toEqual([]);
  });

  it("checks a reply for business terms and secrets like a pull request description", async () => {
    const { publication, work, github } = setup();
    github.state.threads.set("T1", { pull: 7, authors: ["reviewer[bot]"] });
    expect(await publication.replyInThread(work, pull, "T1", reply("see Zorblax"))).toEqual(
      err({
        kind: "content-refused",
        findings: [{ what: "business-term", where: "reply" }],
      }),
    );
    expect(
      await publication.commentOnPullRequest(work, pull, reply("token box-secret-value")),
    ).toEqual(err({ kind: "content-refused", findings: [{ what: "secret", where: "reply" }] }));
    expect(github.state.replies).toEqual([]);
    expect(github.state.conversation).toEqual([]);
  });

  it("writes a conversation comment on the task's pull request", async () => {
    const { publication, work, github } = setup();
    expect(await publication.commentOnPullRequest(work, pull, reply("> link\n\nDone."))).toEqual(
      ok({ url: "https://example.test/pull/7#issuecomment-801", key: "comment:801" }),
    );
    expect(github.state.conversation).toEqual(["7 > link\n\nDone."]);
  });
});
