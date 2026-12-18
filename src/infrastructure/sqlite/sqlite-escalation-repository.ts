import { recorderColumns } from "./sqlite-event-log.js";
import type { DatabaseSync } from "node:sqlite";
import type {
  AnswerRejected,
  EscalationRepository,
  RaiseRejected,
} from "../../application/escalation-repository.js";
import type { DecisionJudgment } from "../../domain/decision-judgment.js";
import type { DecisionReason } from "../../domain/decision-reason.js";
import {
  raiseEscalation,
  type AnsweredEscalation,
  type Escalation,
  type OpenEscalation,
} from "../../domain/escalation.js";
import type { EscalationQuestion } from "../../domain/escalation-question.js";
import type { AgentId, EscalationId, OrganizationId, TaskId } from "../../domain/ids.js";
import type { NewEventOf } from "../../domain/organization-event.js";
import { err, ok, type Result } from "../../domain/result.js";
import { inTransaction } from "./in-transaction.js";
import { readTaskRow, SELECT_TASKS } from "./sqlite-task-repository.js";

const toEscalation = (row: Record<string, unknown>): Escalation => {
  const {
    id,
    organization_id,
    task_id,
    raised_by,
    question,
    raised_at,
    judgment,
    reason,
    decided_at,
  } = row;
  if (
    typeof id !== "string" ||
    typeof organization_id !== "string" ||
    typeof task_id !== "string" ||
    typeof raised_by !== "string" ||
    typeof question !== "string" ||
    typeof raised_at !== "number"
  ) {
    throw new Error("escalations row has an unexpected shape");
  }
  const facts = {
    id: id as EscalationId,
    organizationId: organization_id as OrganizationId,
    taskId: task_id as TaskId,
    raisedBy: raised_by as AgentId,
    question: question as EscalationQuestion,
    raisedAt: new Date(raised_at),
  };
  if (judgment === null && reason === null && decided_at === null) {
    return { ...facts, state: "open" };
  }
  if (
    typeof judgment !== "string" ||
    typeof reason !== "string" ||
    typeof decided_at !== "number"
  ) {
    throw new Error("escalations row has an incomplete decision");
  }
  return {
    ...facts,
    state: "answered",
    decision: {
      judgment: judgment as DecisionJudgment,
      reason: reason as DecisionReason,
      decidedAt: new Date(decided_at),
    },
  };
};

export const sqliteEscalationRepository = (db: DatabaseSync): EscalationRepository => {
  const insert = db.prepare(
    `INSERT INTO escalations (id, organization_id, task_id, raised_by, question, raised_at)
     SELECT ?, organization_id, id, claimed_by, ?, ? FROM tasks
     WHERE organization_id = ? AND id = ? AND claimed_by = ? AND completed_at IS NULL
       AND abandoned_at IS NULL`,
  );
  const update = db.prepare(
    `UPDATE escalations SET judgment = ?, reason = ?, decided_at = ?
     WHERE organization_id = ? AND id = ? AND task_id = ? AND decided_at IS NULL`,
  );
  const findTask = db.prepare(`${SELECT_TASKS} WHERE tasks.organization_id = ? AND tasks.id = ?`);
  const find = db.prepare("SELECT * FROM escalations WHERE organization_id = ? AND id = ?");
  const list = db.prepare(
    "SELECT * FROM escalations WHERE organization_id = ? ORDER BY raised_at, rowid",
  );
  const insertHold = db.prepare(
    `INSERT INTO push_holds (escalation_id, organization_id, task_id, head, base, finding_count)
     VALUES (?, ?, ?, ?, ?, ?)`,
  );
  const insertFinding = db.prepare(
    `INSERT INTO push_hold_findings (escalation_id, ordinal, kind, path, line, term, text)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  const decideHold = db.prepare(
    `UPDATE push_holds SET decision = ?, push = ?
     WHERE organization_id = ? AND escalation_id = ? AND decision IS NULL`,
  );
  const findHold = db.prepare(
    "SELECT 1 FROM push_holds WHERE organization_id = ? AND escalation_id = ?",
  );
  const insertEvent = db.prepare(
    `INSERT INTO events (id, organization_id, task_id, escalation_id, kind, occurred_at, recorded_by_kind, recorded_by_agent, recorded_by_role)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const announce = (
    item: Escalation,
    event: NewEventOf<"escalation-raised" | "decision-recorded">,
  ): void => {
    if (
      item.id !== event.escalationId ||
      item.taskId !== event.taskId ||
      item.organizationId !== event.organizationId
    ) {
      throw new Error("announcement does not match escalation");
    }
    insertEvent.run(
      event.id,
      item.organizationId,
      item.taskId,
      item.id,
      event.kind,
      event.occurredAt.getTime(),
      ...recorderColumns(event.recordedBy),
    );
  };

  return {
    raise: (item, event, hold) =>
      Promise.resolve().then(() =>
        inTransaction(db, (): Result<OpenEscalation, RaiseRejected> => {
          const { id, organizationId, taskId, raisedBy, question, raisedAt } = item;
          if (
            hold !== undefined &&
            (hold.escalationId !== id ||
              hold.organizationId !== organizationId ||
              hold.taskId !== taskId ||
              hold.agentId !== raisedBy)
          )
            throw new Error("push hold does not match escalation");
          const result = insert.run(
            id,
            question,
            raisedAt.getTime(),
            organizationId,
            taskId,
            raisedBy,
          );
          if (Number(result.changes) === 1) {
            if (hold !== undefined) {
              const { head, base, findings, findingCount } = hold;
              insertHold.run(id, organizationId, taskId, head, base, findingCount);
              for (const [ordinal, finding] of findings.entries()) {
                if (finding.kind === "term") {
                  const { path, line, term, text } = finding;
                  insertFinding.run(id, ordinal, "term", path, line, term, text);
                } else {
                  insertFinding.run(id, ordinal, "not-a-file", finding.path, null, null, null);
                }
              }
            }
            announce(item, event);
            return ok(item);
          }
          const task = readTaskRow(findTask.get(organizationId, taskId));
          if (task === undefined) return err({ kind: "not-found" });
          const refusal = raiseEscalation(task, raisedBy, { id, question, raisedAt });
          if (refusal.ok) throw new Error("an allowed escalation failed to persist");
          return refusal;
        }),
      ),

    find: (organizationId, id) => {
      const row = find.get(organizationId, id);
      return Promise.resolve(row === undefined ? undefined : toEscalation(row));
    },

    recordAnswer: (item, event, pushDecision) =>
      Promise.resolve().then(() =>
        inTransaction(db, (): Result<AnsweredEscalation, AnswerRejected> => {
          const { id, organizationId, taskId, decision } = item;
          const result = update.run(
            decision.judgment,
            decision.reason,
            decision.decidedAt.getTime(),
            organizationId,
            id,
            taskId,
          );
          if (Number(result.changes) === 1) {
            if (pushDecision !== undefined) {
              const push = pushDecision === "approved" ? "not-pushed" : null;
              const decided = decideHold.run(pushDecision, push, organizationId, id);
              if (Number(decided.changes) !== 1) throw new Error("no undecided push hold");
            } else if (findHold.get(organizationId, id) !== undefined) {
              throw new Error("a push hold needs a push decision");
            }
            announce(item, event);
            return ok(item);
          }
          const current = find.get(organizationId, id);
          if (current?.["task_id"] !== taskId) {
            return err({ kind: "not-found" });
          }
          return err({ kind: "already-answered" });
        }),
      ),

    list: (organizationId) => Promise.resolve(list.all(organizationId).map(toEscalation)),
  };
};
