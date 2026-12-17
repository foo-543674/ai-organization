import type { EscalationWithRequest } from "../../application/show-escalations.js";
import type { Escalation, PushHold } from "../../contract/escalations.js";
import type { PushHold as HeldPush } from "../../domain/push-hold.js";

const toPushHold = (hold: HeldPush): PushHold => {
  const facts = {
    head: hold.head,
    base: hold.base,
    findings: [...hold.findings],
    findingCount: hold.findingCount,
  };
  switch (hold.state) {
    case "awaiting":
    case "rejected":
      return { ...facts, state: hold.state };
    case "approved":
      return { ...facts, state: "approved", push: hold.push };
  }
};

export const toEscalation = (item: EscalationWithRequest): Escalation => {
  const facts = {
    id: item.id,
    taskId: item.taskId,
    taskRequest: item.taskRequest,
    question: item.question,
    raisedBy: item.raisedBy,
    raisedAt: item.raisedAt.toISOString(),
    ...(item.pushHold === undefined ? {} : { pushHold: toPushHold(item.pushHold) }),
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
