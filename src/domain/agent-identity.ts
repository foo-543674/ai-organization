import type { AgentId, TaskId, EscalationId, PullRequestHandoffId } from "./ids.js";
import type { EventId } from "./organization-event.js";
import type { RoleId } from "./role.js";
import { ok, err, type Result } from "./result.js";

type Trigger = { readonly eventId: EventId; readonly taskId: TaskId } & (
  | { readonly kind: "unclaimed-task-exists" }
  | { readonly kind: "escalation-raised"; readonly escalationId: EscalationId }
  | { readonly kind: "decision-recorded"; readonly escalationId: EscalationId }
  | { readonly kind: "pull-request-blocked"; readonly handoffId: PullRequestHandoffId }
);
export interface AgentIdentity {
  readonly role: RoleId;
  readonly agentId: AgentId;
  readonly trigger: Trigger;
}
/**
 * `publish` is committing the task's code changes, pushing them, opening the pull request and
 * reading the checks of the pushed commit (ADR 0007).
 */
export type AgentOperation =
  | { readonly kind: "claim" | "report" | "escalate" | "publish"; readonly taskId: TaskId }
  | { readonly kind: "add-context"; readonly escalationId: EscalationId };
export interface NotPermitted {
  readonly kind: "not-permitted";
}
export const authorizeAgentOperation = (
  { role, trigger }: AgentIdentity,
  operation: AgentOperation,
): Result<void, NotPermitted> => {
  const permitted =
    operation.kind === "add-context"
      ? role === "context-curator" &&
        trigger.kind === "decision-recorded" &&
        trigger.escalationId === operation.escalationId
      : role === "executor" &&
        trigger.taskId === operation.taskId &&
        // A run started for a new task may claim it; a run resuming the task after the owner's
        // decision or to fix its blocked pull request (ADR 0008) continues the claim it already
        // holds, so it may report, escalate and publish, but not claim.
        (trigger.kind === "unclaimed-task-exists" ||
          ((trigger.kind === "decision-recorded" || trigger.kind === "pull-request-blocked") &&
            operation.kind !== "claim"));
  return permitted ? ok(undefined) : err({ kind: "not-permitted" });
};
