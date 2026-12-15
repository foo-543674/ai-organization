import type { OrganizationId, TaskId } from "../domain/ids.js";
import type { NewEventOf } from "../domain/organization-event.js";
import type { Result } from "../domain/result.js";
import type {
  AbandonedTask,
  AbandonmentRefused,
  ClaimedTask,
  CompletedTask,
  CompletionRefused,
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
   * Persists a completion only if the task is still claimed by the completing agent and not yet
   * completed. Atomic across processes, like recordClaim.
   */
  recordCompletion(task: CompletedTask): Promise<Result<CompletedTask, CompletionRefused>>;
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
}

/** Issues identifiers for new tasks. */
export interface TaskIdIssuer {
  issue(): TaskId;
}

export type ClaimRejected = { readonly kind: "not-found" } | TaskAlreadyClaimed;

export type CompletionRejected = { readonly kind: "not-found" } | CompletionRefused;
