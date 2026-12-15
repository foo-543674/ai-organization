import type { EventKind } from "./organization-event.js";

/** Roles of the MVP organization. Their full definitions live in docs/design/roles.yaml. */
export const ROLE_IDS = ["front-desk", "executor", "context-curator"] as const;
export type RoleId = (typeof ROLE_IDS)[number];

/**
 * Which roles start on which event kinds that the app already records. Must agree with
 * `starts_when` in docs/design/roles.yaml (checked by tests/design-docs.test.ts).
 */
export const ROLES_STARTING_ON: Readonly<Record<EventKind, readonly RoleId[]>> = {
  "unclaimed-task-exists": ["executor"],
  "escalation-raised": ["front-desk"],
  "decision-recorded": ["context-curator"],
};

/** Tells which roles an event of the given kind starts. */
export const rolesStartingOn = (kind: EventKind): readonly RoleId[] => ROLES_STARTING_ON[kind];
