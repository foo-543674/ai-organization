import type { OpenEscalation } from "../domain/escalation.js";
import type { OrganizationId, PullRequestHandoffId, TaskId } from "../domain/ids.js";
import type { NewEventOf } from "../domain/organization-event.js";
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

/** Keeps what the watch handed back for the tasks' blocked pull requests. */
export interface PullRequestHandoffRepository {
  find(
    organizationId: OrganizationId,
    id: PullRequestHandoffId,
  ): Promise<PullRequestHandoff | undefined>;
  latestOf(organizationId: OrganizationId, taskId: TaskId): Promise<PullRequestHandoff | undefined>;
  /** Every hand-off of the task, oldest first. */
  listOf(organizationId: OrganizationId, taskId: TaskId): Promise<readonly PullRequestHandoff[]>;
  /** The ids of the comments any hand-off of the task carried (ADR 0008 decision 11). */
  handedComments(organizationId: OrganizationId, taskId: TaskId): Promise<ReadonlySet<string>>;
  /**
   * Hand-offs (not escalations) of the task with the cause, handed after `since` (all without).
   * A hand-off that carried new comments is not counted: the executor had something new to do
   * (ADR 0008 decision 13).
   */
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
   */
  recordEscalation(
    handoff: PullRequestHandoff & { readonly escalationId: OpenEscalation["id"] },
    escalation: OpenEscalation,
    event: NewEventOf<"escalation-raised">,
  ): Promise<Result<void, TaskNotAwaiting>>;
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
