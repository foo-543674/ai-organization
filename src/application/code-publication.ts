import type {
  CommitMessage,
  PullRequestBody,
  PullRequestTitle,
} from "../domain/code-change-text.js";
import type { AgentId, TaskId } from "../domain/ids.js";
import type { Result } from "../domain/result.js";

/** The task whose code changes are published, and the agent working on it. */
export interface TaskWork {
  readonly taskId: TaskId;
  readonly agentId: AgentId;
}

/** Where pushed content was refused: a business term or a secret value of the box (ADR 0007). */
export interface ContentFinding {
  readonly what: "business-term" | "secret";
  /** The location only (commit, path and line, or the pull request field), never the text. */
  readonly where: string;
}

/** What in a changed workflow or action file may reach the Organization's secrets. */
export type WorkflowTerm =
  | "secrets"
  | "id-token"
  | "environment"
  /** `write` or `write-all`, as `permissions` grant them. */
  | "write"
  /** A YAML escape, tag or directive, which could spell any of the above without writing it. */
  | "yaml-escape"
  /** Text that is not UTF-8 (a NUL, or bytes that do not decode): it cannot be read as written. */
  | "encoding";

/**
 * Why a push needs the owner's approval: a line of a changed workflow or action file, as it is at
 * the pushed head, or such a path that is not a plain file (a symlink or a submodule).
 */
export type WorkflowFinding =
  | {
      readonly kind: "term";
      readonly path: string;
      /** 1-based. */
      readonly line: number;
      readonly term: WorkflowTerm;
      /** The line, trimmed and shortened. Workflows hold no secret values, only their names. */
      readonly text: string;
    }
  | { readonly kind: "not-a-file"; readonly path: string };

/** The commits a push would publish: `head` on top of the last public commit `base`. */
export interface PushedCommits {
  readonly head: string;
  readonly base: string;
}

export type PublicationRefused =
  | { readonly kind: "publication-not-configured" }
  /** The agent has no running run with the task's worktree (the run ended, or no worktree). */
  | { readonly kind: "run-not-found" }
  | { readonly kind: "no-changes" }
  | { readonly kind: "nothing-to-push" }
  | { readonly kind: "not-pushed" }
  | { readonly kind: "content-refused"; readonly findings: readonly ContentFinding[] }
  /** The business-term list is missing, unreadable or empty: nothing is published unchecked. */
  | { readonly kind: "content-check-unavailable"; readonly reason: string }
  /**
   * The push changes a workflow or an action in a way that may reach the Organization's secrets
   * (any workflow on a branch of the repository can read them): only the owner can let it out.
   */
  | {
      readonly kind: "workflow-needs-approval";
      readonly commits: PushedCommits;
      readonly findings: readonly WorkflowFinding[];
    }
  /** The task's commits are no longer the approved ones; nothing was pushed. */
  | { readonly kind: "changed-since-approval" }
  | { readonly kind: "git-failed"; readonly reason: string }
  | { readonly kind: "github-failed"; readonly reason: string };

export interface CommitMade {
  readonly commit: string;
  readonly parent: string;
}

export interface BranchPushed {
  readonly branch: string;
  readonly commit: string;
}

export interface PullRequestRequest {
  readonly title: PullRequestTitle;
  readonly body: PullRequestBody;
  readonly draft: boolean;
  readonly autoMerge: boolean;
}

export type AutoMergeOutcome =
  | { readonly kind: "not-requested" }
  | { readonly kind: "enabled" }
  | { readonly kind: "failed"; readonly reason: string };

export interface PullRequestOpened {
  readonly number: number;
  readonly url: string;
  /** False when a pull request for the task's branch was already open. */
  readonly created: boolean;
  readonly autoMerge: AutoMergeOutcome;
}

/** One check of the pushed commit, with GitHub's own status and conclusion values. */
export interface CheckOutcome {
  readonly name: string;
  readonly status: string;
  readonly conclusion: string | null;
  /** The end of the job's log, for a failed check run by GitHub Actions. */
  readonly logTail?: string;
}

export interface ChecksReport {
  readonly commit: string;
  readonly state: "pending" | "success" | "failure";
  readonly checks: readonly CheckOutcome[];
}

/**
 * Publishes a task's code changes on the agent's behalf: commits them, pushes the task's branch
 * of the Organization's code repository, opens its pull request and reads the checks of the
 * pushed commit. The app holds the credentials; the agent never sees them (ADR 0007).
 */
export interface CodePublication {
  /**
   * Commits every current change of the task's worktree. With `replaceUnpushed`, the commits not
   * yet pushed are replaced by this one (to drop content a push was refused for).
   */
  commit(
    work: TaskWork,
    message: CommitMessage,
    replaceUnpushed: boolean,
  ): Promise<Result<CommitMade, PublicationRefused>>;
  /**
   * Pushes the task's branch after checking its content. Without `approved`, a push whose
   * workflow changes may reach secrets is refused (`workflow-needs-approval`). With `approved`,
   * only exactly those commits are pushed (the workflows are not looked at again); other commits
   * are refused (`changed-since-approval`), and commits already pushed are reported as pushed.
   */
  push(work: TaskWork, approved?: PushedCommits): Promise<Result<BranchPushed, PublicationRefused>>;
  openPullRequest(
    work: TaskWork,
    request: PullRequestRequest,
  ): Promise<Result<PullRequestOpened, PublicationRefused>>;
  /** Stops waiting (and answers with what it has) once `stop` is aborted (the caller left). */
  readChecks(work: TaskWork, stop?: AbortSignal): Promise<Result<ChecksReport, PublicationRefused>>;
}
