/** Roles of the MVP organization. Their full definitions live in docs/design/roles.yaml. */
export const ROLE_IDS = ["front-desk", "executor", "context-curator"] as const;
export type RoleId = (typeof ROLE_IDS)[number];
