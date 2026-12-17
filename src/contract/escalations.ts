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

/** What in a changed workflow or action file made the push wait. */
export const workflowFinding = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("term"),
    path: z.string(),
    line: z.number().int().min(1),
    term: z.enum(["secrets", "id-token", "environment", "write", "yaml-escape", "encoding"]),
    /** The line, trimmed and shortened. */
    text: z.string(),
  }),
  /** A symlink or a submodule: its content could not be read. */
  z.object({ kind: z.literal("not-a-file"), path: z.string() }),
]);
export type WorkflowFinding = z.infer<typeof workflowFinding>;

const pushHoldFacts = {
  /** The commit that would become the head of the task's branch. */
  head: z.string(),
  /** The last public commit of the task's branch when the push was held. */
  base: z.string(),
  /** The first findings; `findingCount` counts all of them. */
  findings: z.array(workflowFinding),
  findingCount: z.number().int().min(0),
};

/** A push held for the owner's approval (ADR 0007), and where it stands. */
export const pushHold = z.discriminatedUnion("state", [
  z.object({ ...pushHoldFacts, state: z.literal("awaiting") }),
  z.object({ ...pushHoldFacts, state: z.literal("rejected") }),
  z.object({
    ...pushHoldFacts,
    state: z.literal("approved"),
    push: z.discriminatedUnion("kind", [
      /** Not pushed yet, or the push failed (`failure`): the executor's next push tries again. */
      z.object({ kind: z.literal("not-pushed"), failure: z.string().optional() }),
      z.object({ kind: z.literal("pushed") }),
      /** The task's commits changed after they were held: nothing was pushed. */
      z.object({ kind: z.literal("changed") }),
    ]),
  }),
]);
export type PushHold = z.infer<typeof pushHold>;

const facts = {
  id: z.string(),
  taskId: z.string(),
  taskRequest: z.string(),
  question: z.string(),
  raisedBy: z.string(),
  raisedAt: z.iso.datetime(),
  /** Present when the escalation holds a push: the answer then has to approve or reject it. */
  pushHold: pushHold.optional(),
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
