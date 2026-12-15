import type { DatabaseSync } from "node:sqlite";
import type { ContextAdditionRepository } from "../../application/context-addition-repository.js";
import { destinationFor, type ContextAddition } from "../../domain/context-addition.js";
import { parseContextLayerId } from "../../domain/context-layer.js";
import type { ContextText } from "../../domain/context-text.js";
import type {
  AgentId,
  ContextAdditionId,
  EscalationId,
  OrganizationId,
  TaskId,
} from "../../domain/ids.js";

const toAddition = (row: Record<string, unknown>): ContextAddition => {
  const { id, organization_id, escalation_id, task_id, layer, placement, location } = row;
  const { text, added_by, added_at, appended } = row;
  const parsed = typeof layer === "string" ? parseContextLayerId(layer) : undefined;
  if (
    !parsed?.ok ||
    typeof id !== "string" ||
    typeof organization_id !== "string" ||
    typeof escalation_id !== "string" ||
    typeof task_id !== "string" ||
    typeof text !== "string" ||
    typeof added_by !== "string" ||
    typeof added_at !== "number"
  ) {
    throw new Error("context_additions row has an unexpected shape");
  }
  const facts = {
    id: id as ContextAdditionId,
    organizationId: organization_id as OrganizationId,
    escalationId: escalation_id as EscalationId,
    taskId: task_id as TaskId,
    text: text as ContextText,
    addedBy: added_by as AgentId,
    addedAt: new Date(added_at),
  };
  const destination = destinationFor(parsed.value);
  if (placement === destination.placement) {
    if (destination.placement === "kept-with-task") {
      if (location === null) return { ...facts, ...destination };
    } else if (typeof location === "string") {
      if (destination.placement === "applied") return { ...facts, ...destination, location };
      if (typeof appended === "string") return { ...facts, ...destination, location, appended };
    }
  }
  throw new Error("context_additions row has an invalid placement");
};

export const sqliteContextAdditionRepository = (db: DatabaseSync): ContextAdditionRepository => {
  const insert = db.prepare(
    `INSERT INTO context_additions
       (id, organization_id, escalation_id, task_id, layer, placement, location,
        text, added_by, added_at, appended)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const list = db.prepare(
    "SELECT * FROM context_additions WHERE organization_id = ? ORDER BY added_at DESC, rowid DESC",
  );
  return {
    record: (item) =>
      Promise.resolve().then(() => {
        insert.run(
          item.id,
          item.organizationId,
          item.escalationId,
          item.taskId,
          item.layer,
          item.placement,
          item.placement === "kept-with-task" ? null : item.location,
          item.text,
          item.addedBy,
          item.addedAt.getTime(),
          item.placement === "awaiting-owner-review" ? item.appended : null,
        );
      }),
    list: (organizationId) => Promise.resolve(list.all(organizationId).map(toAddition)),
  };
};
