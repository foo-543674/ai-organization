import { recorderColumns } from "./sqlite-event-log.js";
import type { DatabaseSync } from "node:sqlite";
import type { TaskRepository } from "../../application/task-repository.js";
import type { AgentOutputTail } from "../../domain/agent-output-tail.js";
import type { ArtifactText } from "../../domain/artifact-text.js";
import type { AgentId, OrganizationId, TaskId } from "../../domain/ids.js";
import type { NewEventOf } from "../../domain/organization-event.js";
import type { RequestText } from "../../domain/request-text.js";
import { err, ok, type Result } from "../../domain/result.js";
import {
  abandonTask,
  completeTask,
  type AbandonedTask,
  type AbandonmentRefused,
  type ClaimedTask,
  type CompletedTask,
  type CompletionRefused,
  type RunEnding,
  type Task,
  type TaskAlreadyClaimed,
  type UnclaimedTask,
} from "../../domain/task.js";
import { inTransaction } from "./in-transaction.js";

interface TaskRow {
  readonly id: string;
  readonly organization_id: string;
  readonly request: string;
  readonly created_at: number;
  readonly claimed_by: string | null;
  readonly claimed_at: number | null;
  readonly completed_at: number | null;
  readonly artifact: string | null;
  readonly abandoned_at: number | null;
  readonly run_ending: string | null;
  readonly output_tail: string | null;
}

const RUN_ENDINGS: readonly RunEnding[] = [
  "ended-without-result",
  "failed",
  "timed-out",
  "not-started",
];

const isNullOr = (value: unknown, type: "string" | "number"): boolean =>
  value === null || typeof value === type;

const isTaskRow = (row: Record<string, unknown>): row is Record<string, unknown> & TaskRow =>
  typeof row["id"] === "string" &&
  typeof row["organization_id"] === "string" &&
  typeof row["request"] === "string" &&
  typeof row["created_at"] === "number" &&
  isNullOr(row["claimed_by"], "string") &&
  isNullOr(row["claimed_at"], "number") &&
  isNullOr(row["completed_at"], "number") &&
  isNullOr(row["artifact"], "string") &&
  isNullOr(row["abandoned_at"], "number") &&
  isNullOr(row["run_ending"], "string") &&
  isNullOr(row["output_tail"], "string");

// Rows were validated by the domain before they were written, so they are re-branded here.
const toTask = (row: TaskRow): Task => {
  const facts = {
    id: row.id as TaskId,
    organizationId: row.organization_id as OrganizationId,
    request: row.request as RequestText,
    createdAt: new Date(row.created_at),
  };
  if (row.claimed_by === null || row.claimed_at === null) return { ...facts, state: "unclaimed" };
  const claimed = {
    ...facts,
    claimedBy: row.claimed_by as AgentId,
    claimedAt: new Date(row.claimed_at),
  };
  if (row.abandoned_at !== null && row.output_tail !== null) {
    const runEnding = RUN_ENDINGS.find((ending) => ending === row.run_ending);
    if (runEnding === undefined) throw new Error("tasks row has an unexpected run ending");
    return {
      ...claimed,
      state: "abandoned",
      abandonedAt: new Date(row.abandoned_at),
      runEnding,
      outputTail: row.output_tail as AgentOutputTail,
    };
  }
  return row.completed_at !== null && row.artifact !== null
    ? {
        ...claimed,
        state: "completed",
        completedAt: new Date(row.completed_at),
        artifact: row.artifact as ArtifactText,
      }
    : { ...claimed, state: "claimed" };
};

export const readTaskRow = (row: Record<string, unknown> | undefined): Task | undefined => {
  if (row === undefined) return undefined;
  if (!isTaskRow(row)) throw new Error("tasks row has an unexpected shape");
  return toTask(row);
};

/** Turns a synchronous SQLite write into a promise that rejects instead of throwing. */
const runAsPromise = (write: () => void): Promise<void> => {
  try {
    write();
    return Promise.resolve();
  } catch (error) {
    return Promise.reject(error instanceof Error ? error : new Error(String(error)));
  }
};

/** Stores tasks in SQLite. Claims and completions are single conditional UPDATEs (atomic). */
export const sqliteTaskRepository = (db: DatabaseSync): TaskRepository => {
  const insert = db.prepare(
    "INSERT INTO tasks (id, organization_id, request, created_at) VALUES (?, ?, ?, ?)",
  );
  const insertEvent = db.prepare(
    "INSERT INTO events (id, organization_id, kind, task_id, occurred_at, recorded_by_kind, recorded_by_agent, recorded_by_role) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  );
  const claim = db.prepare(
    "UPDATE tasks SET claimed_by = ?, claimed_at = ? " +
      "WHERE id = ? AND organization_id = ? AND claimed_by IS NULL",
  );
  const complete = db.prepare(
    "UPDATE tasks SET completed_at = ?, artifact = ? " +
      "WHERE id = ? AND organization_id = ? AND claimed_by = ? AND completed_at IS NULL " +
      "AND abandoned_at IS NULL",
  );
  const abandon = db.prepare(
    `UPDATE tasks SET abandoned_at = ?, run_ending = ?, output_tail = ?
     WHERE id = ? AND organization_id = ? AND claimed_by = ? AND completed_at IS NULL
       AND abandoned_at IS NULL
       AND NOT EXISTS (SELECT 1 FROM escalations
                       WHERE escalations.organization_id = tasks.organization_id
                         AND escalations.task_id = tasks.id
                         AND escalations.raised_by = tasks.claimed_by
                         AND escalations.raised_at >= ?)`,
  );
  const escalatedSince = db.prepare(
    `SELECT 1 FROM escalations
     WHERE organization_id = ? AND task_id = ? AND raised_by = ? AND raised_at >= ?`,
  );
  const findById = db.prepare("SELECT * FROM tasks WHERE organization_id = ? AND id = ?");
  const listByOrganization = db.prepare(
    "SELECT * FROM tasks WHERE organization_id = ? ORDER BY created_at, id",
  );
  const findTask = (organizationId: string, taskId: string): Task | undefined =>
    readTaskRow(findById.get(organizationId, taskId));

  return {
    open: (task: UnclaimedTask, announcement: NewEventOf<"unclaimed-task-exists">): Promise<void> =>
      runAsPromise(() => {
        inTransaction(db, () => {
          insert.run(task.id, task.organizationId, task.request, task.createdAt.getTime());
          insertEvent.run(
            announcement.id,
            announcement.organizationId,
            announcement.kind,
            announcement.taskId,
            announcement.occurredAt.getTime(),
            ...recorderColumns(announcement.recordedBy),
          );
        });
      }),

    find: (organizationId: OrganizationId, taskId: TaskId): Promise<Task | undefined> =>
      Promise.resolve(findTask(organizationId, taskId)),

    recordClaim: (task: ClaimedTask): Promise<Result<ClaimedTask, TaskAlreadyClaimed>> => {
      const { changes } = claim.run(
        task.claimedBy,
        task.claimedAt.getTime(),
        task.id,
        task.organizationId,
      );
      if (Number(changes) === 1) return Promise.resolve(ok(task));
      const winner = findTask(task.organizationId, task.id);
      if (winner === undefined || winner.state === "unclaimed") {
        throw new Error("a claim lost the race, but the task has no recorded claim");
      }
      return Promise.resolve(err({ kind: "already-claimed", claimedBy: winner.claimedBy }));
    },

    recordCompletion: (task: CompletedTask): Promise<Result<CompletedTask, CompletionRefused>> => {
      const { changes } = complete.run(
        task.completedAt.getTime(),
        task.artifact,
        task.id,
        task.organizationId,
        task.claimedBy,
      );
      if (Number(changes) === 1) return Promise.resolve(ok(task));
      // The task changed in the meantime: let the domain rule explain why on the current state.
      const current = findTask(task.organizationId, task.id);
      if (current === undefined) throw new Error("a completed task disappeared from storage");
      const refusal = completeTask(current, task.claimedBy, task.artifact, task.completedAt);
      if (refusal.ok) throw new Error("a completion failed to persist, but the rule allows it");
      return Promise.resolve(refusal);
    },

    recordAbandonment: (
      task: AbandonedTask,
      unlessEscalatedSince: Date,
    ): Promise<Result<AbandonedTask, AbandonmentRefused | { readonly kind: "escalated" }>> => {
      const { changes } = abandon.run(
        task.abandonedAt.getTime(),
        task.runEnding,
        task.outputTail,
        task.id,
        task.organizationId,
        task.claimedBy,
        unlessEscalatedSince.getTime(),
      );
      if (Number(changes) === 1) return Promise.resolve(ok(task));
      // The task changed in the meantime: let the domain rule explain why on the current state.
      const current = findTask(task.organizationId, task.id);
      if (current === undefined) throw new Error("an abandoned task disappeared from storage");
      const refusal = abandonTask(current, task.claimedBy, task, task.abandonedAt);
      if (!refusal.ok) return Promise.resolve(refusal);
      const asked = escalatedSince.get(
        task.organizationId,
        task.id,
        task.claimedBy,
        unlessEscalatedSince.getTime(),
      );
      if (asked === undefined)
        throw new Error("an abandonment failed to persist, but rules allow it");
      return Promise.resolve(err({ kind: "escalated" }));
    },

    list: (organizationId: OrganizationId): Promise<readonly Task[]> =>
      Promise.resolve(
        listByOrganization
          .all(organizationId)
          .map((row) => readTaskRow(row))
          .filter((task): task is Task => task !== undefined),
      ),
  };
};
