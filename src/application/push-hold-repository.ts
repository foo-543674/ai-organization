import type { EscalationId, OrganizationId, TaskId } from "../domain/ids.js";
import type { ApprovedPush, PushHold } from "../domain/push-hold.js";

/**
 * Reads the pushes held for the owner's approval and records what came of approved ones. A hold
 * is written with its escalation, and decided with the owner's answer, by the
 * EscalationRepository (each in one transaction).
 */
export interface PushHoldRepository {
  find(organizationId: OrganizationId, escalationId: EscalationId): Promise<PushHold | undefined>;
  /** Every hold of the Organization, oldest first (for the owner's list of escalations). */
  list(organizationId: OrganizationId): Promise<readonly PushHold[]>;
  /**
   * The tasks with a push still to come: awaiting the owner, or approved and not pushed yet. Their
   * worktrees hold the commits, so they are kept (also after the task ended) (F-0003).
   */
  tasksWithPendingPush(organizationId: OrganizationId): Promise<readonly TaskId[]>;
  /** The task's most recently raised hold. */
  latestFor(organizationId: OrganizationId, taskId: TaskId): Promise<PushHold | undefined>;
  /**
   * Records the server's push of an approved hold. A hold that was pushed or whose approval was
   * spent (`changed`) keeps that outcome; this returns false then, and for a hold not approved.
   */
  recordPush(
    organizationId: OrganizationId,
    escalationId: EscalationId,
    push: ApprovedPush,
  ): Promise<boolean>;
}
