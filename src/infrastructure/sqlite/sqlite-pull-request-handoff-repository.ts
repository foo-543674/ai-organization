import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import type {
  PullRequestHandoff,
  PullRequestHandoffRepository,
  TaskNotAwaiting,
} from "../../application/pull-request-handoff-repository.js";
import type {
  EscalationId,
  OrganizationId,
  PullRequestHandoffId,
  TaskId,
} from "../../domain/ids.js";
import type { QuotedComment, QuotedThread } from "../../domain/pull-request-feedback.js";
import { blockerOf, causeKeyOf } from "../../domain/pull-request-watch.js";
import { err, ok, type Result } from "../../domain/result.js";
import { inTransaction } from "./in-transaction.js";
import { recorderColumns } from "./sqlite-event-log.js";

/**
 * The failing checks' names as a JSON array of strings: they read back exactly as stored, whatever
 * characters the work repository's workflows and Apps put in a name.
 */
const readChecks = (stored: string): readonly string[] => {
  const parsed: unknown = JSON.parse(stored);
  if (!Array.isArray(parsed) || !parsed.every((name) => typeof name === "string"))
    throw new Error("pull_request_handoffs row has unexpected checks");
  return parsed;
};

const quotedComment = z.object({
  id: z.string(),
  author: z.string(),
  url: z.string(),
  body: z.string(),
});
const quotedThread = z.object({
  id: z.string(),
  path: z.string().optional(),
  line: z.int().optional(),
  comments: z.array(quotedComment.omit({ id: true })),
});

/** The quoted feedback as stored: read back exactly, or the row is not ours. */
const readJson = <T>(shape: z.ZodType<T>, stored: string, what: string): T => {
  const parsed = shape.safeParse(JSON.parse(stored));
  if (!parsed.success) throw new Error(`pull_request_handoffs row has unexpected ${what}`);
  return parsed.data;
};
const readThreads = (stored: string): readonly QuotedThread[] =>
  readJson(z.array(quotedThread), stored, "threads").map((thread) => ({
    id: thread.id,
    ...(thread.path === undefined ? {} : { path: thread.path }),
    ...(thread.line === undefined ? {} : { line: thread.line }),
    comments: thread.comments,
  }));
const readComments = (stored: string): readonly QuotedComment[] =>
  readJson(z.array(quotedComment), stored, "comments");

const toHandoff = (row: Record<string, unknown>): PullRequestHandoff => {
  const {
    id,
    organization_id,
    task_id,
    checks,
    threads,
    comments,
    head,
    handed_at,
    run_ended_at,
    escalation_id,
  } = row;
  if (
    typeof id !== "string" ||
    typeof organization_id !== "string" ||
    typeof task_id !== "string" ||
    typeof checks !== "string" ||
    typeof threads !== "string" ||
    typeof comments !== "string" ||
    typeof head !== "string" ||
    typeof handed_at !== "number" ||
    (run_ended_at !== null && typeof run_ended_at !== "number") ||
    (escalation_id !== null && typeof escalation_id !== "string")
  )
    throw new Error("pull_request_handoffs row has an unexpected shape");
  return {
    id: id as PullRequestHandoffId,
    organizationId: organization_id as OrganizationId,
    taskId: task_id as TaskId,
    blocker: blockerOf(readChecks(checks), {
      threads: readThreads(threads),
      comments: readComments(comments),
    }),
    head,
    handedAt: new Date(handed_at),
    ...(run_ended_at === null ? {} : { runEndedAt: new Date(run_ended_at) }),
    ...(escalation_id === null ? {} : { escalationId: escalation_id as EscalationId }),
  };
};

/** Stores the watch's hand-offs in SQLite; each comes with its event or question atomically. */
export const sqlitePullRequestHandoffRepository = (
  db: DatabaseSync,
): PullRequestHandoffRepository => {
  const find = db.prepare(
    "SELECT * FROM pull_request_handoffs WHERE organization_id = ? AND id = ?",
  );
  const latest = db.prepare(
    `SELECT * FROM pull_request_handoffs WHERE organization_id = ? AND task_id = ?
     ORDER BY handed_at DESC, rowid DESC LIMIT 1`,
  );
  const all = db.prepare(
    `SELECT * FROM pull_request_handoffs WHERE organization_id = ? AND task_id = ?
     ORDER BY handed_at, rowid`,
  );
  const count = db.prepare(
    `SELECT count(*) AS n FROM pull_request_handoffs
     WHERE organization_id = ? AND task_id = ? AND cause_key = ? AND escalation_id IS NULL
       AND handed_at > ? AND comments = '[]'`,
  );
  const insert = db.prepare(
    `INSERT INTO pull_request_handoffs
       (id, organization_id, task_id, cause, cause_key, checks, threads, comments, head,
        handed_at, escalation_id)
     SELECT ?, organization_id, id, 'checks-failed', ?, ?, ?, ?, ?, ?, ? FROM tasks
     WHERE organization_id = ? AND id = ? AND reported_at IS NOT NULL AND completed_at IS NULL
       AND abandoned_at IS NULL`,
  );
  const insertEvent = db.prepare(
    `INSERT INTO events (id, organization_id, task_id, escalation_id, handoff_id, kind, occurred_at,
                         recorded_by_kind, recorded_by_agent, recorded_by_role)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const insertEscalation = db.prepare(
    `INSERT INTO escalations (id, organization_id, task_id, raised_by, question, raised_at)
     SELECT ?, organization_id, id, claimed_by, ?, ? FROM tasks
     WHERE organization_id = ? AND id = ? AND claimed_by = ? AND reported_at IS NOT NULL
       AND completed_at IS NULL AND abandoned_at IS NULL`,
  );
  const markEnded = db.prepare(
    `UPDATE pull_request_handoffs SET run_ended_at = ?
     WHERE organization_id = ? AND task_id = ? AND run_ended_at IS NULL AND handed_at <= ?`,
  );

  /** Rolls the transaction back (by throwing) when the task no longer awaits its pull request. */
  class NotAwaiting extends Error {}

  const insertHandoff = (handoff: PullRequestHandoff, escalationId: EscalationId | null): void => {
    const { changes } = insert.run(
      handoff.id,
      causeKeyOf(handoff.blocker),
      JSON.stringify(handoff.blocker.checks),
      JSON.stringify(handoff.blocker.threads),
      JSON.stringify(handoff.blocker.comments),
      handoff.head,
      handoff.handedAt.getTime(),
      escalationId,
      handoff.organizationId,
      handoff.taskId,
    );
    if (Number(changes) !== 1) throw new NotAwaiting();
  };

  const atomically = (write: () => void): Promise<Result<void, TaskNotAwaiting>> => {
    try {
      inTransaction(db, write);
      return Promise.resolve(ok(undefined));
    } catch (error) {
      if (error instanceof NotAwaiting) return Promise.resolve(err({ kind: "task-not-awaiting" }));
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
  };

  return {
    find: (organizationId, id) => {
      const row = find.get(organizationId, id);
      return Promise.resolve(row === undefined ? undefined : toHandoff(row));
    },

    latestOf: (organizationId, taskId) => {
      const row = latest.get(organizationId, taskId);
      return Promise.resolve(row === undefined ? undefined : toHandoff(row));
    },

    listOf: (organizationId, taskId) =>
      Promise.resolve(all.all(organizationId, taskId).map(toHandoff)),

    handedComments: (organizationId, taskId) =>
      Promise.resolve(
        new Set(
          all
            .all(organizationId, taskId)
            .flatMap((row) => toHandoff(row).blocker.comments.map((comment) => comment.id)),
        ),
      ),

    countHandedOff: (organizationId, taskId, causeKey, since) => {
      const row = count.get(organizationId, taskId, causeKey, since?.getTime() ?? -1);
      const n = row?.["n"];
      if (typeof n !== "number") throw new Error("counting hand-offs answered no number");
      return Promise.resolve(n);
    },

    recordHandOff: (handoff, event) => {
      if (event.handoffId !== handoff.id || event.taskId !== handoff.taskId)
        throw new Error("the event does not announce the hand-off");
      return atomically(() => {
        insertHandoff(handoff, null);
        insertEvent.run(
          event.id,
          event.organizationId,
          event.taskId,
          null,
          event.handoffId,
          event.kind,
          event.occurredAt.getTime(),
          ...recorderColumns(event.recordedBy),
        );
      });
    },

    recordEscalation: (handoff, escalation, event) => {
      if (
        escalation.id !== handoff.escalationId ||
        event.escalationId !== escalation.id ||
        escalation.taskId !== handoff.taskId ||
        event.taskId !== handoff.taskId
      )
        throw new Error("the question does not belong to the hand-off");
      return atomically(() => {
        const { changes } = insertEscalation.run(
          escalation.id,
          escalation.question,
          escalation.raisedAt.getTime(),
          escalation.organizationId,
          escalation.taskId,
          escalation.raisedBy,
        );
        if (Number(changes) !== 1) throw new NotAwaiting();
        insertEvent.run(
          event.id,
          event.organizationId,
          event.taskId,
          event.escalationId,
          null,
          event.kind,
          event.occurredAt.getTime(),
          ...recorderColumns(event.recordedBy),
        );
        insertHandoff(handoff, escalation.id);
      });
    },

    markRunEnded: (organizationId, taskId, runStartedAt, at) => {
      markEnded.run(at.getTime(), organizationId, taskId, runStartedAt.getTime());
      return Promise.resolve();
    },
  };
};
