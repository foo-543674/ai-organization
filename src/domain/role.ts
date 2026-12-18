import type { EventKind } from "./organization-event.js";

import type { RoleId } from "./role-id.js";
export { ROLE_IDS, type RoleId } from "./role-id.js";

/**
 * Which roles start on which event kinds that the app already records. Must agree with
 * `starts_when` in docs/design/roles.yaml (checked by tests/design-docs.test.ts).
 */
export const ROLES_STARTING_ON: Readonly<Record<EventKind, readonly RoleId[]>> = {
  "unclaimed-task-exists": ["executor"],
  "escalation-raised": ["front-desk"],
  // The executor started on a decision is not a new agent: the one that asked resumes its task.
  "decision-recorded": ["context-curator", "executor"],
  // Likewise the executor that claimed the task resumes it to fix its pull request (ADR 0008).
  "pull-request-blocked": ["executor"],
};

/** Tells which roles an event of the given kind starts. */
export const rolesStartingOn = (kind: EventKind): readonly RoleId[] => ROLES_STARTING_ON[kind];
