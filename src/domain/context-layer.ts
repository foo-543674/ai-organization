import { err, ok, type Result } from "./result.js";

export const CONTEXT_LAYER_IDS = [
  "one-off",
  "universal-way-of-thinking",
  "situational-way-of-thinking",
  "purpose-context",
] as const;

export type ContextLayerId = (typeof CONTEXT_LAYER_IDS)[number];
export type ContextOwnerId = "task" | "owner" | "organization";

export const LAYER_OWNERS = {
  "one-off": "task",
  "universal-way-of-thinking": "owner",
  "situational-way-of-thinking": "owner",
  "purpose-context": "organization",
} as const satisfies Record<ContextLayerId, ContextOwnerId>;

export const WRITE_GATES = {
  organization: "none",
  owner: "owner-reviews-diff-before-push",
} as const satisfies Record<"owner" | "organization", "none" | "owner-reviews-diff-before-push">;

export interface InvalidContextLayer {
  readonly kind: "invalid-context-layer";
}

export const parseContextLayerId = (raw: string): Result<ContextLayerId, InvalidContextLayer> => {
  const layer = CONTEXT_LAYER_IDS.find((id) => id === raw);
  return layer === undefined ? err({ kind: "invalid-context-layer" }) : ok(layer);
};
