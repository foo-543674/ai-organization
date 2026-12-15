import { err, ok, type Result } from "./result.js";

declare const brand: unique symbol;

export type DecisionReason = string & { readonly [brand]: "DecisionReason" };

export interface InvalidDecisionReason {
  readonly kind: "invalid-decision-reason";
  readonly reason: "empty" | "too-long";
}

export const DECISION_REASON_MAX_LENGTH = 4000;

export const parseDecisionReason = (raw: string): Result<DecisionReason, InvalidDecisionReason> => {
  const value = raw.trim();
  if (value.length === 0) return err({ kind: "invalid-decision-reason", reason: "empty" });
  if (value.length > DECISION_REASON_MAX_LENGTH) {
    return err({ kind: "invalid-decision-reason", reason: "too-long" });
  }
  return ok(value as DecisionReason);
};
