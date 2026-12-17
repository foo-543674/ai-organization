import { z } from "zod";

export const raiseEscalationBody = z.object({ question: z.string() });
export const raiseEscalationResponse = z.object({ escalationId: z.string() });
export type RaiseEscalationResponse = z.infer<typeof raiseEscalationResponse>;

export const DECISION_JUDGMENT_MAX_LENGTH = 4000;
export const DECISION_REASON_MAX_LENGTH = 4000;

export const decisionBody = z.object({
  judgment: z.string().trim().min(1).max(DECISION_JUDGMENT_MAX_LENGTH),
  reason: z.string().trim().min(1).max(DECISION_REASON_MAX_LENGTH),
});
export type DecisionBody = z.infer<typeof decisionBody>;

/**
 * The owner's answer. An escalation that holds a push (a workflow change that may reach the
 * Organization's secrets, ADR 0007) needs `push`; any other escalation must not have it.
 */
export const decisionRequestBody = decisionBody.extend({
  push: z.enum(["approve", "reject"]).optional(),
});
export type DecisionRequestBody = z.infer<typeof decisionRequestBody>;

/** What came of the push the answer decided. */
export const heldPushResult = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("rejected") }),
  z.object({ kind: z.literal("pushed"), branch: z.string(), commit: z.string() }),
  z.object({ kind: z.literal("changed") }),
  z.object({ kind: z.literal("failed"), reason: z.string() }),
]);
export type HeldPushResult = z.infer<typeof heldPushResult>;

const facts = {
  id: z.string(),
  taskId: z.string(),
  taskRequest: z.string(),
  question: z.string(),
  raisedBy: z.string(),
  raisedAt: z.iso.datetime(),
};

export const answeredEscalation = z.object({
  ...facts,
  state: z.literal("answered"),
  ...decisionBody.shape,
  decidedAt: z.iso.datetime(),
});
export type AnsweredEscalation = z.infer<typeof answeredEscalation>;

export const escalation = z.discriminatedUnion("state", [
  z.object({ ...facts, state: z.literal("open") }),
  answeredEscalation,
]);
export type Escalation = z.infer<typeof escalation>;

/** The answered escalation, with what came of the push it decided, if it held one. */
export const decisionResponse = answeredEscalation.extend({ push: heldPushResult.optional() });
export type DecisionResponse = z.infer<typeof decisionResponse>;

export const escalationsResponse = z.object({ escalations: z.array(escalation) });
export type EscalationsResponse = z.infer<typeof escalationsResponse>;
