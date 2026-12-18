import type { ContextAdditionIdIssuer } from "../../application/context-addition-repository.js";
import { randomUUID } from "node:crypto";
import type { AgentIdIssuer } from "../../application/agent-launcher.js";
import type { EscalationIdIssuer } from "../../application/escalation-repository.js";
import type { EventIdIssuer } from "../../application/event-log.js";
import type { TaskIdIssuer } from "../../application/task-repository.js";
import type { PullRequestHandoffIdIssuer } from "../../application/pull-request-handoff-repository.js";
import type {
  AgentId,
  ContextAdditionId,
  EscalationId,
  PullRequestHandoffId,
  TaskId,
} from "../../domain/ids.js";
import type { EventId } from "../../domain/organization-event.js";

/** Issues random UUIDs, which satisfy the TaskId format. */
export const randomTaskIdIssuer: TaskIdIssuer = { issue: () => randomUUID() as TaskId };

/** Issues random UUIDs for events. */
export const randomEventIdIssuer: EventIdIssuer = { issue: () => randomUUID() as EventId };

/** Issues "<role>-<8 hex chars>", which satisfies the AgentId format. */
export const randomAgentIdIssuer: AgentIdIssuer = {
  issue: (role) => `${role}-${randomUUID().slice(0, 8)}` as AgentId,
};

export const randomEscalationIdIssuer: EscalationIdIssuer = {
  issue: () => randomUUID() as EscalationId,
};

export const randomContextAdditionIdIssuer: ContextAdditionIdIssuer = {
  issue: () => randomUUID() as ContextAdditionId,
};

export const randomPullRequestHandoffIdIssuer: PullRequestHandoffIdIssuer = {
  issue: () => randomUUID() as PullRequestHandoffId,
};
