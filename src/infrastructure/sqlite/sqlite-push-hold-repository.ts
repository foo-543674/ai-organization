import type { DatabaseSync } from "node:sqlite";
import type { PushHoldRepository } from "../../application/push-hold-repository.js";
import type { AgentId, EscalationId, OrganizationId, TaskId } from "../../domain/ids.js";
import type { ApprovedPush, PushHold } from "../../domain/push-hold.js";
import type { WorkflowFinding, WorkflowTerm } from "../../domain/workflow-finding.js";

const WORKFLOW_TERMS: readonly string[] = [
  "secrets",
  "id-token",
  "environment",
  "write",
  "yaml-escape",
  "encoding",
] satisfies readonly WorkflowTerm[];

const isWorkflowTerm = (value: unknown): value is WorkflowTerm =>
  typeof value === "string" && WORKFLOW_TERMS.includes(value);

const toFinding = (row: Record<string, unknown>): WorkflowFinding => {
  const { kind, path, line, term, text } = row;
  if (typeof path !== "string") throw new Error("push_hold_findings row has an unexpected shape");
  if (kind === "not-a-file") return { kind, path };
  if (
    kind !== "term" ||
    typeof line !== "number" ||
    !isWorkflowTerm(term) ||
    typeof text !== "string"
  )
    throw new Error("push_hold_findings row has an unexpected shape");
  return { kind, path, line, term, text };
};

const toPushHold = (
  row: Record<string, unknown>,
  findings: readonly WorkflowFinding[],
): PushHold => {
  const { escalation_id, organization_id, task_id, raised_by, head, base, finding_count } = row;
  const { decision, push, push_failure } = row;
  if (
    typeof escalation_id !== "string" ||
    typeof organization_id !== "string" ||
    typeof task_id !== "string" ||
    typeof raised_by !== "string" ||
    typeof head !== "string" ||
    typeof base !== "string" ||
    typeof finding_count !== "number"
  )
    throw new Error("push_holds row has an unexpected shape");
  const facts = {
    escalationId: escalation_id as EscalationId,
    organizationId: organization_id as OrganizationId,
    taskId: task_id as TaskId,
    agentId: raised_by as AgentId,
    head,
    base,
    findings,
    findingCount: finding_count,
  };
  if (decision === null) return { ...facts, state: "awaiting" };
  if (decision === "rejected") return { ...facts, state: "rejected" };
  if (decision !== "approved") throw new Error("push_holds row has an unknown decision");
  switch (push) {
    case "pushed":
    case "changed":
      return { ...facts, state: "approved", push: { kind: push } };
    case "not-pushed":
      return {
        ...facts,
        state: "approved",
        push:
          typeof push_failure === "string"
            ? { kind: "not-pushed", failure: push_failure }
            : { kind: "not-pushed" },
      };
    default:
      throw new Error("push_holds row has an unknown push");
  }
};

const SELECT = `SELECT h.*, e.raised_by FROM push_holds h
  JOIN escalations e ON e.id = h.escalation_id AND e.organization_id = h.organization_id`;

export const sqlitePushHoldRepository = (db: DatabaseSync): PushHoldRepository => {
  const find = db.prepare(`${SELECT} WHERE h.organization_id = ? AND h.escalation_id = ?`);
  const all = db.prepare(`${SELECT} WHERE h.organization_id = ? ORDER BY e.raised_at, e.rowid`);
  const latest = db.prepare(
    `${SELECT} WHERE h.organization_id = ? AND h.task_id = ?
     ORDER BY e.raised_at DESC, e.rowid DESC LIMIT 1`,
  );
  const findingsOf = db.prepare(
    "SELECT * FROM push_hold_findings WHERE escalation_id = ? ORDER BY ordinal",
  );
  // Only an approved hold not pushed yet can change: pushed and spent approvals are final.
  const record = db.prepare(
    `UPDATE push_holds SET push = ?, push_failure = ?
     WHERE organization_id = ? AND escalation_id = ? AND decision = 'approved'
       AND push = 'not-pushed'`,
  );
  const pending = db.prepare(
    `SELECT DISTINCT task_id FROM push_holds
     WHERE organization_id = ? AND (decision IS NULL OR push = 'not-pushed')`,
  );
  const read = (row: Record<string, unknown>): PushHold => {
    const id = row["escalation_id"];
    if (typeof id !== "string") throw new Error("push_holds row has an unexpected shape");
    return toPushHold(row, findingsOf.all(id).map(toFinding));
  };
  return {
    tasksWithPendingPush: (organizationId) =>
      Promise.resolve(
        pending.all(organizationId).map((row) => {
          const id = row["task_id"];
          if (typeof id !== "string") throw new Error("push_holds row has an unexpected shape");
          return id as TaskId;
        }),
      ),
    find: (organizationId, escalationId) => {
      const row = find.get(organizationId, escalationId);
      return Promise.resolve(row === undefined ? undefined : read(row));
    },
    list: (organizationId) => Promise.resolve(all.all(organizationId).map(read)),
    latestFor: (organizationId, taskId) => {
      const row = latest.get(organizationId, taskId);
      return Promise.resolve(row === undefined ? undefined : read(row));
    },
    recordPush: (organizationId, escalationId, push: ApprovedPush) => {
      const failure = push.kind === "not-pushed" ? (push.failure ?? null) : null;
      const result = record.run(push.kind, failure, organizationId, escalationId);
      return Promise.resolve(Number(result.changes) === 1);
    },
  };
};
