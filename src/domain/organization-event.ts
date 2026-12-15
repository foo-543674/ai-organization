import type { EscalationId, OrganizationId, TaskId } from "./ids.js";

declare const brand: unique symbol;

export type EventId = string & { readonly [brand]: "EventId" };

interface EventFacts {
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
  );

export type EventKind = OrganizationEvent["kind"];

export type EventOf<K extends EventKind> = Extract<OrganizationEvent, { kind: K }>;
