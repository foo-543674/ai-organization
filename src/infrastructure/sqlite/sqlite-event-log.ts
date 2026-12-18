import { ROLE_IDS } from "../../domain/role.js";
import type { AgentId } from "../../domain/ids.js";
import type { VerifiedRecorder, RecordedBy } from "../../domain/organization-event.js";
import type { DatabaseSync } from "node:sqlite";
import type { EventLog } from "../../application/event-log.js";
import type {
  EscalationId,
  OrganizationId,
  PullRequestHandoffId,
  TaskId,
} from "../../domain/ids.js";
import type { EventId, OrganizationEvent } from "../../domain/organization-event.js";

export const recorderColumns = (actor: VerifiedRecorder) => {
  return actor.kind === "agent"
    ? ([actor.kind, actor.agentId, actor.role] as const)
    : ([actor.kind, null, null] as const);
};

const readRecorder = (row: Record<string, unknown>): RecordedBy => {
  const kind = row["recorded_by_kind"];
  if (kind === "owner" || kind === "server" || kind === "unverified") return { kind };
  const role = ROLE_IDS.find((value) => value === row["recorded_by_role"]);
  const agentId = row["recorded_by_agent"];
  if (kind === "agent" && role !== undefined && typeof agentId === "string")
    return { kind, role, agentId: agentId as AgentId };
  throw new Error("Invalid event recorder");
};

interface EventRow {
  readonly id: string;
  readonly organization_id: string;
  readonly escalation_id: string | null;
  readonly kind: string;
  readonly task_id: string;
  readonly occurred_at: number;
}

const isEventRow = (row: Record<string, unknown>): row is Record<string, unknown> & EventRow =>
  typeof row["id"] === "string" &&
  typeof row["organization_id"] === "string" &&
  (row["escalation_id"] === null || typeof row["escalation_id"] === "string") &&
  typeof row["kind"] === "string" &&
  typeof row["task_id"] === "string" &&
  typeof row["occurred_at"] === "number";

const toEvent = (row: EventRow & Record<string, unknown>): OrganizationEvent => {
  const facts = {
    recordedBy: readRecorder(row),
    id: row.id as EventId,
    organizationId: row.organization_id as OrganizationId,
    occurredAt: new Date(row.occurred_at),
    taskId: row.task_id as TaskId,
  };
  if (row.kind === "unclaimed-task-exists" && row.escalation_id === null) {
    return { ...facts, kind: row.kind };
  }
  if (
    (row.kind === "escalation-raised" || row.kind === "decision-recorded") &&
    row.escalation_id !== null
  ) {
    return { ...facts, kind: row.kind, escalationId: row.escalation_id as EscalationId };
  }
  const handoffId = row["handoff_id"];
  if (row.kind === "pull-request-blocked" && typeof handoffId === "string") {
    return { ...facts, kind: row.kind, handoffId: handoffId as PullRequestHandoffId };
  }
  throw new Error(`events row has an unexpected kind or escalation id: ${row.kind}`);
};

/** Reads the event table. Taking an event is one UPDATE ... RETURNING, so it is atomic. */
export const sqliteEventLog = (db: DatabaseSync): EventLog => {
  const takeNext = db.prepare(
    "UPDATE events SET dispatched_at = ? WHERE rowid = (" +
      "SELECT rowid FROM events WHERE dispatched_at IS NULL ORDER BY occurred_at, rowid LIMIT 1" +
      ") AND dispatched_at IS NULL RETURNING *",
  );
  return {
    takeNextUndispatched: (at: Date): Promise<OrganizationEvent | undefined> => {
      const row = takeNext.get(at.getTime());
      if (row === undefined) return Promise.resolve(undefined);
      if (!isEventRow(row)) throw new Error("events row has an unexpected shape");
      return Promise.resolve(toEvent(row));
    },
  };
};
