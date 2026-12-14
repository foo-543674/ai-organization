import type { DatabaseSync } from "node:sqlite";
import type { EventLog } from "../../application/event-log.js";
import type { OrganizationId, TaskId } from "../../domain/ids.js";
import type { EventId, OrganizationEvent } from "../../domain/organization-event.js";

interface EventRow {
  readonly id: string;
  readonly organization_id: string;
  readonly kind: string;
  readonly task_id: string;
  readonly occurred_at: number;
}

const isEventRow = (row: Record<string, unknown>): row is Record<string, unknown> & EventRow =>
  typeof row["id"] === "string" &&
  typeof row["organization_id"] === "string" &&
  typeof row["kind"] === "string" &&
  typeof row["task_id"] === "string" &&
  typeof row["occurred_at"] === "number";

const toEvent = (row: EventRow): OrganizationEvent => {
  if (row.kind !== "unclaimed-task-exists") {
    throw new Error(`events row has an unknown kind: ${row.kind}`);
  }
  return {
    id: row.id as EventId,
    organizationId: row.organization_id as OrganizationId,
    occurredAt: new Date(row.occurred_at),
    kind: row.kind,
    taskId: row.task_id as TaskId,
  };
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
