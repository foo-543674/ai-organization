import { z } from "zod";

export const raiseEscalationBody = z.object({ agentId: z.string(), question: z.string() });
export const raiseEscalationResponse = z.object({ escalationId: z.string() });
export type RaiseEscalationResponse = z.infer<typeof raiseEscalationResponse>;

export const DECISION_JUDGMENT_MAX_LENGTH = 4000;
export const DECISION_REASON_MAX_LENGTH = 4000;

export const decisionBody = z.object({
  judgment: z.string().trim().min(1).max(DECISION_JUDGMENT_MAX_LENGTH),
  reason: z.string().trim().min(1).max(DECISION_REASON_MAX_LENGTH),
});
export type DecisionBody = z.infer<typeof decisionBody>;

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

export const escalationsResponse = z.object({ escalations: z.array(escalation) });
export type EscalationsResponse = z.infer<typeof escalationsResponse>;
