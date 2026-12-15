import { err, ok, type Result } from "./result.js";

declare const brand: unique symbol;

export type EscalationQuestion = string & { readonly [brand]: "EscalationQuestion" };

export interface InvalidEscalationQuestion {
  readonly kind: "invalid-escalation-question";
  readonly reason: "empty" | "too-long";
}

export const ESCALATION_QUESTION_MAX_LENGTH = 4000;

export const parseEscalationQuestion = (
  raw: string,
): Result<EscalationQuestion, InvalidEscalationQuestion> => {
  const value = raw.trim();
  if (value.length === 0) return err({ kind: "invalid-escalation-question", reason: "empty" });
  if (value.length > ESCALATION_QUESTION_MAX_LENGTH) {
    return err({ kind: "invalid-escalation-question", reason: "too-long" });
  }
  return ok(value as EscalationQuestion);
};
