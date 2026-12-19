import type { OrganizationId, TaskId } from "../domain/ids.js";
import type { NewEventOf } from "../domain/organization-event.js";
import type { Result } from "../domain/result.js";
import type {
  AbandonedTask,
  AbandonmentRefused,
  AdoptionRefused,
  AwaitingPullRequestTask,
  ClaimedTask,
  CompletedTask,
  CompletionRefused,
  PullRequestRef,
  SettlementRefused,
  Task,
  TaskAlreadyClaimed,
  UnclaimedTask,
} from "../domain/task.js";

/** Stores tasks as shared organizational state that every agent sees. */
export interface TaskRepository {
  /**
   * Stores a new task together with the event that announces it, atomically: either both are
   * recorded or neither is, so no task is left without a signal for the roles that act on it.
   */
  open(task: UnclaimedTask, announcement: NewEventOf<"unclaimed-task-exists">): Promise<void>;
  find(organizationId: OrganizationId, taskId: TaskId): Promise<Task | undefined>;
  /**
   * Persists a claim only if nobody claimed the task in the meantime. Atomic across processes:
   * when several agents record a claim for the same task concurrently, exactly one succeeds and
   * the others learn who won.
   */
  recordClaim(task: ClaimedTask): Promise<Result<ClaimedTask, TaskAlreadyClaimed>>;
  /**
   * Persists a report (a completion, or the artifact of a task awaiting its pull request) only if
   * the task is still held by the reporting agent and neither completed nor abandoned, and a
   * completion only if the task does not await a pull request. Atomic across processes, like
   * recordClaim.
   */
  recordReport<T extends CompletedTask | AwaitingPullRequestTask>(
    task: T,
  ): Promise<Result<T, CompletionRefused>>;
  /**
   * Persists that a task's pull request was merged or closed, only if the task still awaits it.
   * Atomic across processes, like recordClaim. The artifact stored is the latest report as stored,
   * with `serverNote` under it as `withServerNote` puts it (a report may have come since `task`
   * was read).
   */
  recordSettlement(
    task: CompletedTask,
    serverNote?: string,
  ): Promise<Result<CompletedTask, SettlementRefused>>;
  /**
   * Persists an abandonment only if the task is still claimed by the same agent, not completed,
   * and that agent raised no escalation on it at or after `unlessEscalatedSince` (the start of
   * the run that ended). Atomic across processes, like recordClaim.
   */
  recordAbandonment(
    task: AbandonedTask,
    unlessEscalatedSince: Date,
  ): Promise<Result<AbandonedTask, AbandonmentRefused | { readonly kind: "escalated" }>>;
  list(organizationId: OrganizationId): Promise<readonly Task[]>;
  /**
   * Remembers the pull request the server opened (or found open) for the task's branch, so a
   * report knows the task waits for it (ADR 0008). The latest one recorded wins.
   */
  recordPullRequest(
    organizationId: OrganizationId,
    taskId: TaskId,
    pullRequest: PullRequestRef,
    at: Date,
  ): Promise<void>;
  findPullRequest(
    organizationId: OrganizationId,
    taskId: TaskId,
  ): Promise<PullRequestRef | undefined>;
  /**
   * The completed tasks that may have an open pull request nobody recorded (they completed before
   * ADR 0008): no pull request is recorded for them, and they were never looked up for one.
   */
  listAdoptionCandidates(organizationId: OrganizationId): Promise<readonly CompletedTask[]>;
  /**
   * Records that the completed task was looked up for an open pull request, and, with `adopted`,
   * puts it back on that pull request (adoptPullRequest), atomically. Refused, with nothing
   * written, unless the task is still a completed adoption candidate.
   */
  recordAdoptionCheck(
    task: CompletedTask,
    checkedAt: Date,
    adopted: AwaitingPullRequestTask | undefined,
  ): Promise<Result<void, AdoptionRefused>>;
}

/** Issues identifiers for new tasks. */
export interface TaskIdIssuer {
  issue(): TaskId;
}

export type ClaimRejected = { readonly kind: "not-found" } | TaskAlreadyClaimed;

export type CompletionRejected = { readonly kind: "not-found" } | CompletionRefused;
