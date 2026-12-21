import type {
  AutoMergeOutcome,
  ChecksReport,
  CheckOutcome,
  CheckRunReport,
  PullRequestUpdate,
  CodePublication,
  PublicationRefused,
  TaskWork,
} from "../../application/code-publication.js";
import {
  PULL_REQUEST_BODY_MAX_LENGTH,
  PULL_REQUEST_TITLE_MAX_LENGTH,
} from "../../domain/code-change-text.js";
import { conversationCommentKey, threadCommentKey } from "../../domain/pull-request-discussion.js";
import { err, ok, type Result } from "../../domain/result.js";
import {
  findInPushedLog,
  findInText,
  findWorkflowSecretUse,
  isWorkflowPath,
  needsWorkflowsPermission,
  type ForbiddenContent,
} from "../code/published-content.js";
import {
  taskBranch,
  type CommitAuthor,
  type TaskWorktrees,
  type WorktreeReader,
} from "../code/task-worktrees.js";
import {
  gitAuthorization,
  type CheckRun,
  type GitHubRepositoryApi,
  type PullRequest,
} from "./github-api.js";

/**
 * The pull request's title and body are shown up to what `aiorg pr --update` accepts, so a text
 * shown whole can be written back whole. A longer one is cut, and the executor is told not to
 * update it (the update replaces the whole text and would drop the rest).
 */
export const SHOWN_TITLE_CHARS = PULL_REQUEST_TITLE_MAX_LENGTH;
export const SHOWN_BODY_CHARS = PULL_REQUEST_BODY_MAX_LENGTH;

/** Line breaks as the update reads them (CRLF and CR become LF), so the lengths compare alike. */
const asUpdateReads = (text: string): string => text.replace(/\r\n?/g, "\n");

export interface GitHubCodePublicationOptions {
  readonly worktrees: TaskWorktrees;
  readonly github: GitHubRepositoryApi;
  /** The running run of the agent on the task that has the task's worktree lent to it. */
  readonly readerOf: (work: TaskWork) => WorktreeReader | undefined;
  readonly author: CommitAuthor;
  /** The branch pull requests target (the code repository's branch). */
  readonly baseBranch: string;
  /** Whether pushes go over https (then they carry an installation token). */
  readonly pushesOverHttps: boolean;
  /** Reads what must not be published, each time (the term list may change). */
  readonly forbiddenContent: () => Promise<Result<ForbiddenContent, string>>;
  /** How long one call waits for the checks of the pushed commit to finish, and how often it looks. */
  readonly checksWaitMs: number;
  readonly checksPollMs: number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly now?: () => number;
}

/** Log lines given back per failed Actions job, and how many jobs' logs at most. */
export const LOG_TAIL_CHARS = 6000;
export const LOGGED_JOBS_MAX = 3;

/** Keep the start of failed checks' output and bound the number of annotation requests. */
export const CHECK_OUTPUTS_MAX = 5;
export const CHECK_OUTPUT_TITLE_CHARS = 200;
export const CHECK_OUTPUT_SUMMARY_CHARS = 4000;
export const CHECK_OUTPUT_TEXT_CHARS = 2000;
export const CHECK_ANNOTATIONS_MAX = 10;
export const CHECK_ANNOTATION_MESSAGE_CHARS = 400;
export const CHECK_ANNOTATION_PATH_CHARS = 300;

const oneLine = (text: string, max: number): string => {
  const line = text.replace(/\r\n?|\n/g, " ");
  return line.length <= max ? line : `${line.slice(0, max)} [cut]`;
};

const head = (text: string, max: number): string =>
  text.length <= max
    ? text
    : `${text.slice(0, max)}\n[cut: ${String(text.length - max)} more characters]`;

const checkOutput = async (
  github: GitHubRepositoryApi,
  token: string,
  run: CheckRun,
): Promise<CheckRunReport | undefined> => {
  if (run.output === undefined) return undefined;
  const { title, summary, text, annotationsCount } = run.output;
  if (!title && !summary && !text && annotationsCount <= 0) return undefined;
  const fields = {
    ...(title ? { title: oneLine(title, CHECK_OUTPUT_TITLE_CHARS) } : {}),
    ...(summary ? { summary: head(summary, CHECK_OUTPUT_SUMMARY_CHARS) } : {}),
    ...(text ? { text: head(text, CHECK_OUTPUT_TEXT_CHARS) } : {}),
  };
  if (annotationsCount <= 0) return { ...fields, annotations: [] };
  const listed = await github.checkRunAnnotations(token, run.id, CHECK_ANNOTATIONS_MAX);
  if (!listed.ok) return { ...fields, annotations: [], annotationsUnavailable: listed.error };
  const annotations = listed.value.slice(0, CHECK_ANNOTATIONS_MAX).map((item) => ({
    ...item,
    path: oneLine(item.path, CHECK_ANNOTATION_PATH_CHARS),
    message: head(item.message, CHECK_ANNOTATION_MESSAGE_CHARS),
  }));
  return { ...fields, annotations };
};

/** Conclusions of a completed check run that let a pull request through. */
export const PASSING_CONCLUSIONS: ReadonlySet<string> = new Set(["success", "neutral", "skipped"]);
const PASSING = PASSING_CONCLUSIONS;

/** Pending until every check run exists and completed; then failure if any did not pass. */
export const summarizeChecks = (runs: readonly CheckRun[]): ChecksReport["state"] => {
  if (runs.length === 0 || runs.some((run) => run.status !== "completed")) return "pending";
  return runs.every((run) => run.conclusion !== null && PASSING.has(run.conclusion))
    ? "success"
    : "failure";
};

const githubFailed = (reason: string) => err({ kind: "github-failed", reason } as const);

/**
 * Publishes a task's code changes through the Organization's GitHub App (ADR 0007). The App's
 * tokens stay in the server: one is issued for each operation and used only here. What the agent
 * gets back from GitHub is limited to its pull request's number and URL and the checks of the
 * commit the server pushed, with failed checks' output and failed Actions jobs' logs.
 */
export const gitHubCodePublication = (options: GitHubCodePublicationOptions): CodePublication => {
  const sleep =
    options.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
  const now = options.now ?? Date.now;

  const forbidden = async (): Promise<Result<ForbiddenContent, PublicationRefused>> => {
    const read = await options.forbiddenContent();
    return read.ok ? read : err({ kind: "content-check-unavailable", reason: read.error });
  };

  const checkPullRequest = async (
    request: PullRequestUpdate,
  ): Promise<Result<void, PublicationRefused>> => {
    const content = await forbidden();
    if (!content.ok) return content;
    const findings = [
      ...findInText(request.title, "pull request title", content.value),
      ...findInText(request.body, "pull request body", content.value),
    ];
    return findings.length > 0 ? err({ kind: "content-refused", findings }) : ok(undefined);
  };

  const checkReply = async (text: string): Promise<Result<void, PublicationRefused>> => {
    const content = await forbidden();
    if (!content.ok) return content;
    const findings = findInText(text, "reply", content.value);
    return findings.length > 0 ? err({ kind: "content-refused", findings }) : ok(undefined);
  };

  /**
   * Reserves auto-merge only when the repository allows it (ADR 0009). A setting that could not
   * be read is a failed reservation: the pull request is open all the same.
   */
  const reserveIfAllowed = async (
    token: string,
    pullRequest: PullRequest,
  ): Promise<AutoMergeOutcome> => {
    const allowed = await options.github.autoMergeAllowed(token);
    if (!allowed.ok) return { kind: "failed", reason: allowed.error };
    if (!allowed.value) return { kind: "not-reserved", why: "not-allowed" };
    const enabled = await options.github.enableAutoMerge(token, pullRequest);
    return enabled.ok ? { kind: "enabled" } : { kind: "failed", reason: enabled.error };
  };

  return {
    commit: async (work, message, replaceUnpushed) => {
      const reader = options.readerOf(work);
      if (reader === undefined) return err({ kind: "run-not-found" });
      const made = await options.worktrees.commit(
        work.taskId,
        reader,
        message,
        options.author,
        replaceUnpushed,
      );
      return made.ok ? made : err(made.error);
    },

    updateBranch: async (work) => {
      const reader = options.readerOf(work);
      if (reader === undefined) return err({ kind: "run-not-found" });
      const updated = await options.worktrees.updateBranch(work.taskId, reader, options.author);
      return updated.ok ? updated : err(updated.error);
    },

    push: async (work, approved) => {
      const content = await forbidden();
      if (!content.ok) return content;
      const changes = await options.worktrees.changesToPush(work.taskId, isWorkflowPath);
      if (!changes.ok) {
        // Pushed in between (by the agent's own push of the approved commits, or an earlier try).
        if (
          changes.error.kind === "nothing-to-push" &&
          approved !== undefined &&
          (await options.worktrees.pushedCommit(work.taskId)) === approved.head
        )
          return ok({ branch: taskBranch(work.taskId), commit: approved.head });
        if (changes.error.kind === "nothing-to-push" && approved !== undefined)
          return err({ kind: "changed-since-approval" });
        return err(changes.error);
      }
      const { head, base } = changes.value;
      if (approved !== undefined && (approved.head !== head || approved.base !== base))
        return err({ kind: "changed-since-approval" });
      // Business terms and secret values first: a refused push never reaches the owner's screen.
      const findings = findInPushedLog(changes.value.log, content.value);
      if (findings.length > 0) return err({ kind: "content-refused", findings });
      if (approved === undefined) {
        const workflow = findWorkflowSecretUse(changes.value.files);
        if (workflow.length > 0)
          return err({
            kind: "workflow-needs-approval",
            commits: { head, base },
            findings: workflow,
          });
      }
      let authorization: string | undefined;
      if (options.pushesOverHttps) {
        // GitHub asks for the permission only for changes under .github/workflows (F-0006), and
        // judges by the whole update of the branch: workflow changes a merge of the branch
        // brought count too, though they need no approval.
        const workflows = changes.value.updatedPaths.some(needsWorkflowsPermission);
        const token = await options.github.issueToken({ workflows });
        if (!token.ok) return githubFailed(token.error);
        authorization = gitAuthorization(token.value);
      }
      const pushed = await options.worktrees.push(work.taskId, changes.value.head, authorization);
      return pushed.ok ? pushed : err(pushed.error);
    },

    openPullRequest: async (work, request) => {
      if ((await options.worktrees.pushedCommit(work.taskId)) === undefined)
        return err({ kind: "not-pushed" });
      const checked = await checkPullRequest(request);
      if (!checked.ok) return checked;
      const token = await options.github.issueToken();
      if (!token.ok) return githubFailed(token.error);
      const branch = taskBranch(work.taskId);
      const existing = await options.github.findOpenPullRequest(token.value, branch);
      if (!existing.ok) return githubFailed(existing.error);
      let pullRequest: PullRequest | undefined = existing.value;
      const created = pullRequest === undefined;
      if (pullRequest === undefined) {
        const opened = await options.github.createPullRequest(token.value, {
          title: request.title,
          body: request.body,
          head: branch,
          base: options.baseBranch,
          draft: request.draft,
        });
        if (!opened.ok) return githubFailed(opened.error);
        pullRequest = opened.value;
      }
      // By the repository's own GitHub settings, never by the executor (ADR 0008 decision 25, ADR
      // 0009). A failure is not the executor's to fix: the watch reads the setting again, and
      // reserves again or merges once GitHub finds the pull request mergeable.
      const autoMerge: AutoMergeOutcome = request.draft
        ? { kind: "not-reserved", why: "draft" }
        : await reserveIfAllowed(token.value, pullRequest);
      return ok({ number: pullRequest.number, url: pullRequest.url, created, autoMerge });
    },

    updatePullRequest: async (work, update) => {
      const checked = await checkPullRequest(update);
      if (!checked.ok) return checked;
      const token = await options.github.issueToken();
      if (!token.ok) return githubFailed(token.error);
      const branch = taskBranch(work.taskId);
      const existing = await options.github.findOpenPullRequest(token.value, branch);
      if (!existing.ok) return githubFailed(existing.error);
      if (existing.value === undefined) return err({ kind: "pull-request-not-found" });
      const updated = await options.github.updatePullRequest(token.value, existing.value.number, {
        title: update.title,
        body: update.body,
      });
      if (!updated.ok) return githubFailed(updated.error);
      return ok({ number: updated.value.number, url: updated.value.url });
    },

    readPullRequest: async (work) => {
      const token = await options.github.issueToken();
      if (!token.ok) return githubFailed(token.error);
      const branch = taskBranch(work.taskId);
      const existing = await options.github.findOpenPullRequest(token.value, branch);
      if (!existing.ok) return githubFailed(existing.error);
      if (existing.value === undefined) return err({ kind: "pull-request-not-found" });
      const { number, url } = existing.value;
      if (existing.value.title === undefined || existing.value.body === undefined)
        return githubFailed("listing the branch's pull requests: the answer has no title or body");
      const title = asUpdateReads(existing.value.title);
      const body = asUpdateReads(existing.value.body);
      const titleCut = title.length - SHOWN_TITLE_CHARS;
      const bodyCut = body.length - SHOWN_BODY_CHARS;
      return ok({
        number,
        url,
        title: title.slice(0, SHOWN_TITLE_CHARS),
        body: body.slice(0, SHOWN_BODY_CHARS),
        ...(titleCut > 0 ? { titleCut } : {}),
        ...(bodyCut > 0 ? { bodyCut } : {}),
      });
    },

    // Replies leave the box like the pull request's text, so they are checked the same way.
    replyInThread: async (_work, pullRequest, threadId, text) => {
      const checked = await checkReply(text);
      if (!checked.ok) return checked;
      const token = await options.github.issueToken();
      if (!token.ok) return githubFailed(token.error);
      // Only a thread on the task's own pull request.
      const on = await options.github.reviewThreadPullRequest(token.value, threadId);
      if (!on.ok) return githubFailed(on.error);
      if (on.value !== pullRequest.number) return err({ kind: "comment-not-found" });
      const replied = await options.github.replyInThread(token.value, threadId, text);
      if (!replied.ok) return githubFailed(replied.error);
      return ok({
        url: replied.value.url,
        key: threadCommentKey(replied.value.id),
        authors: replied.value.threadAuthors,
        self: replied.value.author,
      });
    },

    commentOnPullRequest: async (_work, pullRequest, text) => {
      const checked = await checkReply(text);
      if (!checked.ok) return checked;
      const token = await options.github.issueToken();
      if (!token.ok) return githubFailed(token.error);
      const added = await options.github.addConversationComment(
        token.value,
        pullRequest.number,
        text,
      );
      if (!added.ok) return githubFailed(added.error);
      return ok({ url: added.value.url, key: conversationCommentKey(added.value.id) });
    },

    resolveThread: async (_work, threadId) => {
      const token = await options.github.issueToken();
      if (!token.ok) return githubFailed(token.error);
      const resolved = await options.github.resolveThread(token.value, threadId);
      return resolved.ok ? ok(undefined) : githubFailed(resolved.error);
    },

    readChecks: async (work, stop) => {
      // A function, so each call reads the signal again after the awaits in between.
      const callerLeft = (): boolean => stop?.aborted === true;
      const commit = await options.worktrees.pushedCommit(work.taskId);
      if (commit === undefined) return err({ kind: "not-pushed" });
      const token = await options.github.issueToken();
      if (!token.ok) return githubFailed(token.error);
      const deadline = now() + options.checksWaitMs;
      let runs: readonly CheckRun[];
      for (;;) {
        const listed = await options.github.checkRuns(token.value, commit);
        if (!listed.ok) return githubFailed(listed.error);
        runs = listed.value;
        if (summarizeChecks(runs) !== "pending" || now() + options.checksPollMs > deadline) break;
        if (callerLeft()) break;
        await sleep(options.checksPollMs);
        if (callerLeft()) break;
      }
      const state = summarizeChecks(runs);
      const checks: CheckOutcome[] = [];
      let failures = 0;
      let jobs = 0;
      for (const run of runs) {
        const outcome = { name: run.name, status: run.status, conclusion: run.conclusion };
        if (run.status !== "completed" || PASSING.has(run.conclusion ?? "")) {
          checks.push(outcome);
          continue;
        }
        failures += 1;
        const output =
          failures <= CHECK_OUTPUTS_MAX
            ? await checkOutput(options.github, token.value, run)
            : undefined;
        const reported = output === undefined ? outcome : { ...outcome, output };
        if (run.app !== "github-actions" || jobs >= LOGGED_JOBS_MAX) {
          checks.push(reported);
          continue;
        }
        jobs += 1;
        const log = await options.github.jobLogTail(token.value, run.id, LOG_TAIL_CHARS);
        checks.push({ ...reported, logTail: log.ok ? log.value : `(${log.error})` });
      }
      return ok({ commit, state, checks });
    },
  };
};
