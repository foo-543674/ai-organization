import { err, ok, type Result } from "./result.js";

declare const brand: unique symbol;

export type DecisionJudgment = string & { readonly [brand]: "DecisionJudgment" };

export interface InvalidDecisionJudgment {
  readonly kind: "invalid-decision-judgment";
  readonly reason: "empty" | "too-long";
}

export const DECISION_JUDGMENT_MAX_LENGTH = 4000;

export const parseDecisionJudgment = (
  raw: string,
): Result<DecisionJudgment, InvalidDecisionJudgment> => {
  const value = raw.trim();
  if (value.length === 0) return err({ kind: "invalid-decision-judgment", reason: "empty" });
  if (value.length > DECISION_JUDGMENT_MAX_LENGTH) {
    return err({ kind: "invalid-decision-judgment", reason: "too-long" });
  }
  return ok(value as DecisionJudgment);
};
