import type { EscalationWithRequest } from "../../application/show-escalations.js";
import type { Escalation } from "../../contract/escalations.js";

export const toEscalation = (item: EscalationWithRequest): Escalation => {
  const facts = {
    id: item.id,
    taskId: item.taskId,
    taskRequest: item.taskRequest,
    question: item.question,
    raisedBy: item.raisedBy,
    raisedAt: item.raisedAt.toISOString(),
  };
  return item.state === "open"
    ? { ...facts, state: "open" }
    : {
        ...facts,
        state: "answered",
        judgment: item.decision.judgment,
        reason: item.decision.reason,
        decidedAt: item.decision.decidedAt.toISOString(),
      };
};
