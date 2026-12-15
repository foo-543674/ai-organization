import type { AgentId, TaskId, EscalationId } from "./ids.js";
import type { EventId } from "./organization-event.js";
import type { RoleId } from "./role.js";
import { ok, err, type Result } from "./result.js";

type Trigger = { readonly eventId: EventId; readonly taskId: TaskId } & (
  | { readonly kind: "unclaimed-task-exists" }
  | { readonly kind: "escalation-raised"; readonly escalationId: EscalationId }
  | { readonly kind: "decision-recorded"; readonly escalationId: EscalationId }
);
export interface AgentIdentity {
  readonly role: RoleId;
  readonly agentId: AgentId;
  readonly trigger: Trigger;
}
export type AgentOperation =
  | { readonly kind: "claim" | "report" | "escalate"; readonly taskId: TaskId }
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
        trigger.kind === "unclaimed-task-exists" &&
        trigger.taskId === operation.taskId;
  return permitted ? ok(undefined) : err({ kind: "not-permitted" });
};
