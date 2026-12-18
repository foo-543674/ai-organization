import type { OpenEscalation } from "../domain/escalation.js";
import type { OrganizationId, PullRequestHandoffId, TaskId } from "../domain/ids.js";
import type { NewEventOf } from "../domain/organization-event.js";
import type { ForwardedItem, ThreadRef } from "../domain/pull-request-discussion.js";
import type { PullRequestBlocker } from "../domain/pull-request-watch.js";
import type { Result } from "../domain/result.js";

/**
 * One observation of a task's blocked pull request the server's watch acted on (ADR 0008): handed
 * to the task's executor, or, with `escalationId`, put to the owner instead.
 */
export interface PullRequestHandoff {
  readonly id: PullRequestHandoffId;
  readonly organizationId: OrganizationId;
  readonly taskId: TaskId;
  readonly blocker: PullRequestBlocker;
  /** The head commit of the pull request when it was observed. */
  readonly head: string;
  readonly handedAt: Date;
  /** When the executor run that took it on ended (undefined while it waits or runs). */
  readonly runEndedAt?: Date;
  readonly escalationId?: OpenEscalation["id"];
}

/** The task no longer awaits its pull request for the agent that claimed it. */
export interface TaskNotAwaiting {
  readonly kind: "task-not-awaiting";
}

/** What the server keeps about a task's pull request comments (ADR 0008 decision 7). */
export interface CommentMarks {
  /** Keys of comments the executor replied to, and of the server's own replies. */
  readonly handled: ReadonlySet<string>;
  /** `ThreadRef.askedKey` of the threads already named to the owner. */
  readonly asked: ReadonlySet<string>;
}

/** A thread the server resolved unread, for the report to the owner once the task ends. */
export interface DismissedThread {
  readonly thread: ThreadRef;
  readonly resolvedAt: Date;
}

/** Keeps what the watch handed back for the tasks' blocked pull requests. */
export interface PullRequestHandoffRepository {
  find(
    organizationId: OrganizationId,
    id: PullRequestHandoffId,
  ): Promise<PullRequestHandoff | undefined>;
  latestOf(organizationId: OrganizationId, taskId: TaskId): Promise<PullRequestHandoff | undefined>;
  /** Hand-offs (not escalations) of the task with the cause, handed after `since` (all without). */
  countHandedOff(
    organizationId: OrganizationId,
    taskId: TaskId,
    causeKey: string,
    since: Date | undefined,
  ): Promise<number>;
  /**
   * Stores a hand-off with the event that resumes the task's executor, atomically, only while the
   * task awaits its pull request.
   */
  recordHandOff(
    handoff: PullRequestHandoff,
    event: NewEventOf<"pull-request-blocked">,
  ): Promise<Result<void, TaskNotAwaiting>>;
  /**
   * Stores the owner's question raised for the task's executor, its event and the hand-off record
   * that remembers it, atomically, only while the task awaits its pull request for that executor.
   * For unresolved threads, their `askedKey`s are kept as asked in the same transaction.
   */
  recordEscalation(
    handoff: PullRequestHandoff & { readonly escalationId: OpenEscalation["id"] },
    escalation: OpenEscalation,
    event: NewEventOf<"escalation-raised">,
  ): Promise<Result<void, TaskNotAwaiting>>;
  /** The comment marks of the task (empty sets for a task without any). */
  commentMarks(organizationId: OrganizationId, taskId: TaskId): Promise<CommentMarks>;
  /** Keeps the comment keys as handled (the executor replied, or the server wrote them). */
  markHandled(
    organizationId: OrganizationId,
    taskId: TaskId,
    keys: readonly string[],
    at: Date,
  ): Promise<void>;
  /**
   * The item with this target in the latest hand-off of review comments to the task's executor
   * that holds it: what the executor may reply to (only what was handed to it).
   */
  handedItem(
    organizationId: OrganizationId,
    taskId: TaskId,
    target: string,
  ): Promise<ForwardedItem | undefined>;
  /** Keeps a thread the server resolved unread (once per thread). */
  recordDismissed(
    organizationId: OrganizationId,
    taskId: TaskId,
    dismissed: DismissedThread,
  ): Promise<void>;
  dismissedOf(organizationId: OrganizationId, taskId: TaskId): Promise<readonly DismissedThread[]>;
  /**
   * Marks the hand-offs of the task handed at or before `runStartedAt` whose run has not ended as
   * ended at `at`: an executor run on the task started after them and has ended.
   */
  markRunEnded(
    organizationId: OrganizationId,
    taskId: TaskId,
    runStartedAt: Date,
    at: Date,
  ): Promise<void>;
}

/** Issues identifiers for new hand-offs. */
export interface PullRequestHandoffIdIssuer {
  issue(): PullRequestHandoffId;
}
