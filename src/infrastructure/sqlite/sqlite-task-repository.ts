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
  reportTask,
  settlePullRequest,
  type AbandonedTask,
  type AbandonmentRefused,
  type AdoptionRefused,
  type AwaitingPullRequestTask,
  type ClaimedTask,
  type CompletedTask,
  type CompletionRefused,
  type PullRequestOutcome,
  type PullRequestRef,
  type RunEnding,
  type SettlementRefused,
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
  readonly reported_at: number | null;
  readonly reported_artifact: string | null;
  readonly pull_request_outcome: string | null;
  readonly pull_request_closed_as: string | null;
  readonly pull_request_number: number | null;
  readonly pull_request_url: string | null;
}

/**
 * Selects tasks with the pull request recorded for each (ADR 0008). Every reader of task rows
 * uses it, so `readTaskRow` always sees the pull request columns.
 */
export const SELECT_TASKS = `SELECT tasks.*, task_pull_requests.number AS pull_request_number,
         task_pull_requests.url AS pull_request_url
  FROM tasks LEFT JOIN task_pull_requests
    ON task_pull_requests.task_id = tasks.id
   AND task_pull_requests.organization_id = tasks.organization_id`;

const RUN_ENDINGS: readonly RunEnding[] = [
  "ended-without-result",
  "failed",
  "timed-out",
  "not-started",
];

/**
 * How an outcome is stored: GitHub's outcome, and for a pull request the server closed because
 * its change was in the base already, why (ADR 0008 decision 27).
 */
const STORED_OUTCOMES: Readonly<
  Record<PullRequestOutcome, { readonly outcome: string; readonly closedAs: string | null }>
> = {
  merged: { outcome: "merged", closedAs: null },
  closed: { outcome: "closed", closedAs: null },
  "already-in-base": { outcome: "closed", closedAs: "already-in-base" },
};

const outcomeOf = (row: TaskRow): PullRequestOutcome | undefined =>
  (Object.keys(STORED_OUTCOMES) as PullRequestOutcome[]).find(
    (outcome) =>
      STORED_OUTCOMES[outcome].outcome === row.pull_request_outcome &&
      STORED_OUTCOMES[outcome].closedAs === row.pull_request_closed_as,
  );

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
  isNullOr(row["output_tail"], "string") &&
  isNullOr(row["reported_at"], "number") &&
  isNullOr(row["reported_artifact"], "string") &&
  isNullOr(row["pull_request_outcome"], "string") &&
  isNullOr(row["pull_request_closed_as"], "string") &&
  isNullOr(row["pull_request_number"], "number") &&
  isNullOr(row["pull_request_url"], "string");

const pullRequestOf = (row: TaskRow): PullRequestRef | undefined =>
  row.pull_request_number === null || row.pull_request_url === null
    ? undefined
    : { number: row.pull_request_number, url: row.pull_request_url };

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
  const pullRequest = pullRequestOf(row);
  if (row.completed_at !== null && row.artifact !== null) {
    const completed: CompletedTask = {
      ...claimed,
      state: "completed",
      completedAt: new Date(row.completed_at),
      artifact: row.artifact as ArtifactText,
    };
    if (row.pull_request_outcome === null) return completed;
    const outcome = outcomeOf(row);
    if (outcome === undefined || pullRequest === undefined)
      throw new Error("tasks row has an unexpected pull request outcome");
    return { ...completed, pullRequest: { ...pullRequest, outcome } };
  }
  if (row.reported_at !== null && row.reported_artifact !== null) {
    if (pullRequest === undefined) throw new Error("a task awaits a pull request it has not");
    return {
      ...claimed,
      state: "awaiting-pull-request",
      reportedAt: new Date(row.reported_at),
      artifact: row.reported_artifact as ArtifactText,
      pullRequest,
    };
  }
  return { ...claimed, state: "claimed" };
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
      "AND abandoned_at IS NULL AND reported_at IS NULL",
  );
  const reportAwaiting = db.prepare(
    "UPDATE tasks SET reported_at = ?, reported_artifact = ? " +
      "WHERE id = ? AND organization_id = ? AND claimed_by = ? AND completed_at IS NULL " +
      "AND abandoned_at IS NULL",
  );
  const settle = db.prepare(
    "UPDATE tasks SET completed_at = ?, artifact = ?, pull_request_outcome = ?, " +
      "pull_request_closed_as = ? " +
      "WHERE id = ? AND organization_id = ? AND reported_at IS NOT NULL " +
      "AND completed_at IS NULL AND abandoned_at IS NULL",
  );
  const abandon = db.prepare(
    `UPDATE tasks SET abandoned_at = ?, run_ending = ?, output_tail = ?
     WHERE id = ? AND organization_id = ? AND claimed_by = ? AND completed_at IS NULL
       AND abandoned_at IS NULL AND reported_at IS NULL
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
  const recordPullRequest = db.prepare(
    `INSERT INTO task_pull_requests (task_id, organization_id, number, url, recorded_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (task_id) DO UPDATE SET number = excluded.number, url = excluded.url,
                                         recorded_at = excluded.recorded_at`,
  );
  const findPullRequest = db.prepare(
    "SELECT number, url FROM task_pull_requests WHERE organization_id = ? AND task_id = ?",
  );
  const findById = db.prepare(`${SELECT_TASKS} WHERE tasks.organization_id = ? AND tasks.id = ?`);
  const listByOrganization = db.prepare(
    `${SELECT_TASKS} WHERE tasks.organization_id = ? ORDER BY tasks.created_at, tasks.id`,
  );
  const findTask = (organizationId: string, taskId: string): Task | undefined =>
    readTaskRow(findById.get(organizationId, taskId));
  // A completed task with no pull request recorded (so no outcome either) and never looked up.
  const CANDIDATE = `tasks.completed_at IS NOT NULL AND tasks.pull_request_outcome IS NULL
    AND NOT EXISTS (SELECT 1 FROM task_pull_requests
                    WHERE task_pull_requests.task_id = tasks.id)
    AND NOT EXISTS (SELECT 1 FROM pull_request_adoption_checks
                    WHERE pull_request_adoption_checks.task_id = tasks.id)`;
  const listCandidates = db.prepare(
    `${SELECT_TASKS} WHERE tasks.organization_id = ? AND ${CANDIDATE}
     ORDER BY tasks.created_at, tasks.id`,
  );
  const insertAdoptionCheck = db.prepare(
    `INSERT INTO pull_request_adoption_checks (task_id, organization_id, checked_at)
     SELECT id, organization_id, ? FROM tasks
     WHERE id = ? AND organization_id = ? AND claimed_by = ? AND ${CANDIDATE}`,
  );
  const reopenOnPullRequest = db.prepare(
    `UPDATE tasks SET reported_at = completed_at, reported_artifact = artifact,
                      completed_at = NULL, artifact = NULL
     WHERE id = ? AND organization_id = ? AND claimed_by = ? AND completed_at IS NOT NULL
       AND pull_request_outcome IS NULL AND abandoned_at IS NULL`,
  );
  /** Rolls an adoption back (by throwing) when the task is no longer a candidate. */
  class NotCandidate extends Error {}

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

    recordReport: <T extends CompletedTask | AwaitingPullRequestTask>(
      task: T,
    ): Promise<Result<T, CompletionRefused>> => {
      const { changes } =
        task.state === "completed"
          ? complete.run(
              task.completedAt.getTime(),
              task.artifact,
              task.id,
              task.organizationId,
              task.claimedBy,
            )
          : reportAwaiting.run(
              task.reportedAt.getTime(),
              task.artifact,
              task.id,
              task.organizationId,
              task.claimedBy,
            );
      if (Number(changes) === 1) return Promise.resolve(ok(task));
      // The task changed in the meantime: let the domain rule explain why on the current state.
      const current = findTask(task.organizationId, task.id);
      if (current === undefined) throw new Error("a reported task disappeared from storage");
      const at = task.state === "completed" ? task.completedAt : task.reportedAt;
      const refusal = reportTask(
        current,
        task.claimedBy,
        task.artifact,
        at,
        task.state === "completed" ? undefined : task.pullRequest,
      );
      if (refusal.ok) throw new Error("a report failed to persist, but the rule allows it");
      return Promise.resolve(refusal);
    },

    recordSettlement: (
      task: CompletedTask,
      serverNote?: string,
    ): Promise<Result<CompletedTask, SettlementRefused>> => {
      if (task.pullRequest === undefined)
        throw new Error("a settlement needs the pull request's outcome");
      const stored = STORED_OUTCOMES[task.pullRequest.outcome];
      // The settled artifact is the latest report as stored (a report may have come since the task
      // was read), with the server's note under it. The read and the write are one IMMEDIATE
      // transaction, so no report, abandonment or settlement from another process comes between.
      const pullRequest = task.pullRequest;
      return Promise.resolve(
        inTransaction(db, (): Result<CompletedTask, SettlementRefused> => {
          const current = findTask(task.organizationId, task.id);
          if (current === undefined) throw new Error("a settled task disappeared from storage");
          const settled = settlePullRequest(
            current,
            pullRequest.outcome,
            task.completedAt,
            serverNote,
          );
          if (!settled.ok) return settled;
          const { changes } = settle.run(
            task.completedAt.getTime(),
            settled.value.artifact,
            stored.outcome,
            stored.closedAs,
            task.id,
            task.organizationId,
          );
          if (Number(changes) !== 1)
            throw new Error("a settlement failed to persist, but the rule allows it");
          const completed = findTask(task.organizationId, task.id);
          if (completed?.state !== "completed") throw new Error("a settled task did not complete");
          return ok(completed);
        }),
      );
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

    recordPullRequest: (
      organizationId: OrganizationId,
      taskId: TaskId,
      pullRequest: PullRequestRef,
      at: Date,
    ): Promise<void> =>
      runAsPromise(() => {
        recordPullRequest.run(
          taskId,
          organizationId,
          pullRequest.number,
          pullRequest.url,
          at.getTime(),
        );
      }),

    findPullRequest: (
      organizationId: OrganizationId,
      taskId: TaskId,
    ): Promise<PullRequestRef | undefined> => {
      const row = findPullRequest.get(organizationId, taskId);
      if (row === undefined) return Promise.resolve(undefined);
      const { number, url } = row;
      if (typeof number !== "number" || typeof url !== "string")
        throw new Error("task_pull_requests row has an unexpected shape");
      return Promise.resolve({ number, url });
    },

    listAdoptionCandidates: (organizationId: OrganizationId): Promise<readonly CompletedTask[]> =>
      Promise.resolve(
        listCandidates
          .all(organizationId)
          .map((row) => readTaskRow(row))
          .filter((task): task is CompletedTask => task?.state === "completed"),
      ),

    recordAdoptionCheck: (
      task: CompletedTask,
      checkedAt: Date,
      adopted: AwaitingPullRequestTask | undefined,
    ): Promise<Result<void, AdoptionRefused>> => {
      if (
        adopted !== undefined &&
        (adopted.id !== task.id ||
          adopted.organizationId !== task.organizationId ||
          adopted.claimedBy !== task.claimedBy)
      )
        throw new Error("the adopted task is not the one looked up");
      try {
        inTransaction(db, () => {
          const checked = insertAdoptionCheck.run(
            checkedAt.getTime(),
            task.id,
            task.organizationId,
            task.claimedBy,
          );
          if (Number(checked.changes) !== 1) throw new NotCandidate();
          if (adopted === undefined) return;
          recordPullRequest.run(
            adopted.id,
            adopted.organizationId,
            adopted.pullRequest.number,
            adopted.pullRequest.url,
            checkedAt.getTime(),
          );
          const reopened = reopenOnPullRequest.run(
            adopted.id,
            adopted.organizationId,
            adopted.claimedBy,
          );
          if (Number(reopened.changes) !== 1) throw new NotCandidate();
        });
        return Promise.resolve(ok(undefined));
      } catch (error) {
        if (error instanceof NotCandidate)
          return Promise.resolve(err({ kind: "not-completed-without-pull-request" }));
        return Promise.reject(error instanceof Error ? error : new Error(String(error)));
      }
    },
  };
};
