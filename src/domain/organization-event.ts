import type { RoleId } from "./role-id.js";
import type { AgentId, EscalationId, OrganizationId, PullRequestHandoffId, TaskId } from "./ids.js";
/** `server` is the server's own watch of the tasks' pull requests (ADR 0008). */
export type VerifiedRecorder =
  | { readonly kind: "owner" }
  | { readonly kind: "server" }
  | { readonly kind: "agent"; readonly agentId: AgentId; readonly role: RoleId };

export type RecordedBy = VerifiedRecorder | { readonly kind: "unverified" };

declare const brand: unique symbol;

export type EventId = string & { readonly [brand]: "EventId" };

interface EventFacts {
  readonly recordedBy: RecordedBy;
  readonly id: EventId;
  readonly organizationId: OrganizationId;
  readonly taskId: TaskId;
  readonly occurredAt: Date;
}

/**
 * A signal for roles to start acting, recorded in the organization's event table. Agents never
 * talk to each other; they write events, and a deterministic program hands each event to the
 * roles that start on it (docs/design/roles.yaml `events`).
 */
export type OrganizationEvent = EventFacts &
  (
    | { readonly kind: "unclaimed-task-exists" }
    | { readonly kind: "escalation-raised"; readonly escalationId: EscalationId }
    | { readonly kind: "decision-recorded"; readonly escalationId: EscalationId }
    /** The task's pull request is blocked by a new cause, for its executor to fix (ADR 0008). */
    | { readonly kind: "pull-request-blocked"; readonly handoffId: PullRequestHandoffId }
  );

export type EventKind = OrganizationEvent["kind"];

export type EventOf<K extends EventKind> = Extract<OrganizationEvent, { kind: K }>;

export type NewEventOf<K extends EventKind> = EventOf<K> & {
  readonly recordedBy: VerifiedRecorder;
};
