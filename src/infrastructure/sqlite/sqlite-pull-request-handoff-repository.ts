import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import type {
  DismissedThread,
  PullRequestHandoff,
  PullRequestHandoffRepository,
  TaskNotAwaiting,
} from "../../application/pull-request-handoff-repository.js";
import type { ForwardedItem } from "../../domain/pull-request-discussion.js";
import type {
  EscalationId,
  OrganizationId,
  PullRequestHandoffId,
  TaskId,
} from "../../domain/ids.js";
import {
  causeKeyOf,
  checksFailed,
  mergeConflict,
  mergeRequirements,
  mergeRequirementsAskedKey,
  type PullRequestBlocker,
} from "../../domain/pull-request-watch.js";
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

const quotedShape = z.object({
  key: z.string(),
  author: z.string(),
  url: z.string(),
  body: z.string(),
  cut: z.int().optional(),
});
const itemShape = z.union([
  z.object({
    target: z.object({ kind: z.literal("thread"), id: z.string() }),
    path: z.string().optional(),
    line: z.int().optional(),
    comments: z.array(quotedShape),
  }),
  z.object({
    target: z.object({ kind: z.literal("review"), id: z.int() }),
    state: z.string(),
    comments: z.tuple([quotedShape]),
  }),
  z.object({
    target: z.object({ kind: z.literal("comment"), id: z.int() }),
    comments: z.tuple([quotedShape]),
  }),
]);
const threadRefShape = z.object({
  id: z.string(),
  url: z.string(),
  authors: z.array(z.string()),
  askedKey: z.string(),
});

/** Stored JSON read back in its shape; anything else is a broken database (a bug). */
const readJson = <T>(stored: string, shape: z.ZodType<T>, what: string): T => {
  const parsed = shape.safeParse(JSON.parse(stored));
  if (!parsed.success) throw new Error(`${what} has an unexpected shape`);
  return parsed.data;
};

const readItems = (stored: string): readonly ForwardedItem[] =>
  readJson(stored, z.array(itemShape), "pull_request_handoffs comments") as ForwardedItem[];

const requirementShape = z.enum([
  "draft",
  "behind-base",
  "code-owner-review",
  "review-required",
  "changes-requested",
  "blocked",
]);

const blockerOf = (
  cause: string,
  checks: string,
  comments: string,
  reasons: string,
): PullRequestBlocker => {
  switch (cause) {
    case "merge-requirements":
      return mergeRequirements(
        readJson(reasons, z.array(requirementShape), "pull_request_handoffs reasons"),
      );
    case "checks-failed":
      return checksFailed(readChecks(checks));
    case "merge-conflict":
      return mergeConflict;
    case "review-comments":
      return { kind: "review-comments", items: readItems(comments) };
    case "unresolved-threads":
      return {
        kind: "unresolved-threads",
        threads: readJson(comments, z.array(threadRefShape), "pull_request_handoffs threads"),
      };
    default:
      throw new Error("pull_request_handoffs row has an unexpected cause");
  }
};

const commentsOf = (blocker: PullRequestBlocker): string =>
  JSON.stringify(
    blocker.kind === "review-comments"
      ? blocker.items
      : blocker.kind === "unresolved-threads"
        ? blocker.threads
        : [],
  );

const toHandoff = (row: Record<string, unknown>): PullRequestHandoff => {
  const {
    id,
    organization_id,
    task_id,
    cause,
    checks,
    comments,
    reasons,
    head,
    handed_at,
    run_ended_at,
    escalation_id,
  } = row;
  if (
    typeof cause !== "string" ||
    typeof id !== "string" ||
    typeof organization_id !== "string" ||
    typeof task_id !== "string" ||
    typeof checks !== "string" ||
    typeof comments !== "string" ||
    typeof reasons !== "string" ||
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
    blocker: blockerOf(cause, checks, comments, reasons),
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
  const count = db.prepare(
    `SELECT count(*) AS n FROM pull_request_handoffs
     WHERE organization_id = ? AND task_id = ? AND cause_key = ? AND escalation_id IS NULL
       AND handed_at > ?`,
  );
  const insert = db.prepare(
    `INSERT INTO pull_request_handoffs
       (id, organization_id, task_id, cause, cause_key, checks, comments, reasons, head,
        handed_at, escalation_id)
     SELECT ?, organization_id, id, ?, ?, ?, ?, ?, ?, ?, ? FROM tasks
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
  const marks = db.prepare(
    "SELECT mark, key FROM pull_request_comment_marks WHERE organization_id = ? AND task_id = ?",
  );
  const insertMark = db.prepare(
    `INSERT OR IGNORE INTO pull_request_comment_marks
       (organization_id, task_id, mark, key, marked_at) VALUES (?, ?, ?, ?, ?)`,
  );
  // The latest hand-off to the executor of review comments whose items name the target.
  const handed = db.prepare(
    `SELECT item.value AS item FROM pull_request_handoffs AS h, json_each(h.comments) AS item
     WHERE h.organization_id = ? AND h.task_id = ? AND h.cause = 'review-comments'
       AND h.escalation_id IS NULL
       AND json_extract(item.value, '$.target.kind') || ':' ||
           json_extract(item.value, '$.target.id') = ?
     ORDER BY h.handed_at DESC, h.rowid DESC LIMIT 1`,
  );
  const insertDismissed = db.prepare(
    `INSERT OR IGNORE INTO pull_request_dismissed_threads
       (organization_id, task_id, thread_id, url, authors, resolved_at) VALUES (?, ?, ?, ?, ?, ?)`,
  );
  const dismissed = db.prepare(
    `SELECT thread_id, url, authors, resolved_at FROM pull_request_dismissed_threads
     WHERE organization_id = ? AND task_id = ? ORDER BY resolved_at, rowid`,
  );

  /** Rolls the transaction back (by throwing) when the task no longer awaits its pull request. */
  class NotAwaiting extends Error {}

  const insertHandoff = (handoff: PullRequestHandoff, escalationId: EscalationId | null): void => {
    const { changes } = insert.run(
      handoff.id,
      handoff.blocker.kind,
      causeKeyOf(handoff.blocker),
      JSON.stringify(handoff.blocker.kind === "checks-failed" ? handoff.blocker.checks : []),
      commentsOf(handoff.blocker),
      JSON.stringify(handoff.blocker.kind === "merge-requirements" ? handoff.blocker.reasons : []),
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
        if (handoff.blocker.kind === "unresolved-threads")
          for (const thread of handoff.blocker.threads)
            insertMark.run(
              handoff.organizationId,
              handoff.taskId,
              "asked",
              thread.askedKey,
              handoff.handedAt.getTime(),
            );
        if (handoff.blocker.kind === "merge-requirements")
          insertMark.run(
            handoff.organizationId,
            handoff.taskId,
            "asked",
            mergeRequirementsAskedKey(handoff.blocker, handoff.head),
            handoff.handedAt.getTime(),
          );
      });
    },

    commentMarks: (organizationId, taskId) => {
      const handled = new Set<string>();
      const asked = new Set<string>();
      for (const row of marks.all(organizationId, taskId)) {
        const { mark, key } = row;
        if (typeof key !== "string") throw new Error("pull_request_comment_marks row has no key");
        if (mark === "handled") handled.add(key);
        else if (mark === "asked") asked.add(key);
        else throw new Error("pull_request_comment_marks row has an unexpected mark");
      }
      return Promise.resolve({ handled, asked });
    },

    markHandled: (organizationId, taskId, keys, at) => {
      inTransaction(db, () => {
        for (const key of keys)
          insertMark.run(organizationId, taskId, "handled", key, at.getTime());
      });
      return Promise.resolve();
    },

    handedItem: (organizationId, taskId, target) => {
      const row = handed.get(organizationId, taskId, target);
      const item = row?.["item"];
      if (row === undefined) return Promise.resolve(undefined);
      if (typeof item !== "string") throw new Error("handed item is not JSON text");
      return Promise.resolve(readJson(item, itemShape, "handed item") as ForwardedItem);
    },

    recordDismissed: (organizationId, taskId, { thread, resolvedAt }) => {
      insertDismissed.run(
        organizationId,
        taskId,
        thread.id,
        thread.url,
        JSON.stringify(thread.authors),
        resolvedAt.getTime(),
      );
      return Promise.resolve();
    },

    dismissedOf: (organizationId, taskId) =>
      Promise.resolve(
        dismissed.all(organizationId, taskId).map((row): DismissedThread => {
          const { thread_id, url, authors, resolved_at } = row;
          if (
            typeof thread_id !== "string" ||
            typeof url !== "string" ||
            typeof authors !== "string" ||
            typeof resolved_at !== "number"
          )
            throw new Error("pull_request_dismissed_threads row has an unexpected shape");
          return {
            thread: {
              id: thread_id,
              url,
              authors: readJson(authors, z.array(z.string()), "dismissed thread authors"),
              askedKey: thread_id,
            },
            resolvedAt: new Date(resolved_at),
          };
        }),
      ),

    markRunEnded: (organizationId, taskId, runStartedAt, at) => {
      markEnded.run(at.getTime(), organizationId, taskId, runStartedAt.getTime());
      return Promise.resolve();
    },
  };
};
