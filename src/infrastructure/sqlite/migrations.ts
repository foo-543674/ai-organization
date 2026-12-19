/**
 * Ordered schema migrations. Append new entries; never edit an applied one.
 * Timestamps are INTEGER epoch milliseconds (never strings).
 */
export const migrations: readonly string[] = [
  `CREATE TABLE tasks (
     id TEXT PRIMARY KEY,
     organization_id TEXT NOT NULL,
     request TEXT NOT NULL,
     created_at INTEGER NOT NULL,
     claimed_by TEXT,
     claimed_at INTEGER,
     CHECK ((claimed_by IS NULL) = (claimed_at IS NULL))
   ) STRICT;
   CREATE INDEX tasks_by_organization ON tasks (organization_id, created_at);`,
  // Completion of tasks, and the event table the dispatcher reads. tasks is rebuilt because
  // SQLite cannot add table-level CHECK constraints to an existing table.
  `CREATE TABLE tasks_next (
     id TEXT PRIMARY KEY,
     organization_id TEXT NOT NULL,
     request TEXT NOT NULL,
     created_at INTEGER NOT NULL,
     claimed_by TEXT,
     claimed_at INTEGER,
     completed_at INTEGER,
     artifact TEXT,
     CHECK ((claimed_by IS NULL) = (claimed_at IS NULL)),
     CHECK ((completed_at IS NULL) = (artifact IS NULL)),
     CHECK (completed_at IS NULL OR claimed_by IS NOT NULL)
   ) STRICT;
   INSERT INTO tasks_next (id, organization_id, request, created_at, claimed_by, claimed_at)
     SELECT id, organization_id, request, created_at, claimed_by, claimed_at FROM tasks;
   DROP TABLE tasks;
   ALTER TABLE tasks_next RENAME TO tasks;
   CREATE INDEX tasks_by_organization ON tasks (organization_id, created_at);
   CREATE TABLE events (
     id TEXT PRIMARY KEY,
     organization_id TEXT NOT NULL,
     kind TEXT NOT NULL CHECK (kind IN ('unclaimed-task-exists')),
     task_id TEXT NOT NULL REFERENCES tasks (id),
     occurred_at INTEGER NOT NULL,
     dispatched_at INTEGER
   ) STRICT;
   CREATE INDEX events_undispatched ON events (occurred_at) WHERE dispatched_at IS NULL;`,
  `CREATE TABLE escalations (
     id TEXT PRIMARY KEY,
     organization_id TEXT NOT NULL,
     task_id TEXT NOT NULL REFERENCES tasks (id),
     raised_by TEXT NOT NULL,
     question TEXT NOT NULL,
     raised_at INTEGER NOT NULL,
     judgment TEXT,
     reason TEXT,
     decided_at INTEGER,
     CHECK ((judgment IS NULL AND reason IS NULL AND decided_at IS NULL) OR
            (judgment IS NOT NULL AND reason IS NOT NULL AND decided_at IS NOT NULL))
   ) STRICT;
   CREATE INDEX escalations_by_organization ON escalations (organization_id, raised_at);
   CREATE TABLE events_next (
     id TEXT PRIMARY KEY,
     organization_id TEXT NOT NULL,
     kind TEXT NOT NULL CHECK (kind IN ('unclaimed-task-exists', 'escalation-raised', 'decision-recorded')),
     task_id TEXT NOT NULL REFERENCES tasks (id),
     occurred_at INTEGER NOT NULL,
     dispatched_at INTEGER,
     escalation_id TEXT REFERENCES escalations (id),
     CHECK ((kind = 'unclaimed-task-exists') = (escalation_id IS NULL))
   ) STRICT;
   INSERT INTO events_next (rowid, id, organization_id, kind, task_id, occurred_at, dispatched_at)
     SELECT rowid, id, organization_id, kind, task_id, occurred_at, dispatched_at FROM events;
   DROP TABLE events;
   ALTER TABLE events_next RENAME TO events;
   CREATE INDEX events_undispatched ON events (occurred_at) WHERE dispatched_at IS NULL;`,
  `CREATE TABLE context_additions (
     id TEXT PRIMARY KEY,
     organization_id TEXT NOT NULL,
     escalation_id TEXT NOT NULL REFERENCES escalations (id),
     task_id TEXT NOT NULL REFERENCES tasks (id),
     layer TEXT NOT NULL CHECK (layer IN ('one-off', 'universal-way-of-thinking',
                                          'situational-way-of-thinking', 'purpose-context')),
     placement TEXT NOT NULL CHECK (placement IN ('kept-with-task', 'applied', 'awaiting-owner-review')),
     location TEXT,
     text TEXT NOT NULL,
     added_by TEXT NOT NULL,
     added_at INTEGER NOT NULL,
     CHECK ((placement = 'kept-with-task') = (location IS NULL)),
     CHECK ((layer = 'one-off' AND placement = 'kept-with-task') OR
            (layer = 'purpose-context' AND placement = 'applied') OR
            (layer IN ('universal-way-of-thinking', 'situational-way-of-thinking')
             AND placement = 'awaiting-owner-review'))
   ) STRICT;
   CREATE INDEX context_additions_by_organization ON context_additions (organization_id, added_at);`,
  // Reconstruct the old block for existing reviews without changing the working copies.
  `ALTER TABLE context_additions ADD COLUMN appended TEXT;
   UPDATE context_additions
   SET appended = '## Decision ' || escalation_id || ' (' ||
       (SELECT strftime('%Y-%m-%dT%H:%M:%fZ', decided_at / 1000.0, 'unixepoch')
        FROM escalations WHERE id = context_additions.escalation_id) ||
       ')' || char(10, 10) || text || char(10, 10)
   WHERE placement = 'awaiting-owner-review';`,
  `ALTER TABLE events ADD COLUMN recorded_by_kind TEXT NOT NULL DEFAULT 'unverified'
     CHECK (recorded_by_kind IN ('owner','agent','unverified'));
   ALTER TABLE events ADD COLUMN recorded_by_agent TEXT;
   ALTER TABLE events ADD COLUMN recorded_by_role TEXT
     CHECK ((recorded_by_kind = 'agent') = (recorded_by_agent IS NOT NULL)
        AND (recorded_by_kind = 'agent') = (recorded_by_role IS NOT NULL));`,
  // A task whose executor's run ended without a result or a question (ADR 0005 decision 5, and
  // the abandoned-task rule in docs/design/architecture.md). Only a claimed, uncompleted task can
  // be abandoned.
  `ALTER TABLE tasks ADD COLUMN abandoned_at INTEGER;
   ALTER TABLE tasks ADD COLUMN run_ending TEXT
     CHECK (run_ending IN ('ended-without-result', 'failed', 'timed-out', 'not-started'));
   ALTER TABLE tasks ADD COLUMN output_tail TEXT
     CHECK ((abandoned_at IS NULL) = (run_ending IS NULL)
        AND (abandoned_at IS NULL) = (output_tail IS NULL)
        AND (abandoned_at IS NULL OR (claimed_by IS NOT NULL AND completed_at IS NULL)));`,
  // A push held for the owner's approval because its workflow changes may reach the
  // Organization's secrets (ADR 0007). One per escalation; the owner's answer sets `decision` in
  // the same transaction as the escalation's, and an approved push records what came of it.
  `CREATE TABLE push_holds (
     escalation_id TEXT PRIMARY KEY REFERENCES escalations (id),
     organization_id TEXT NOT NULL,
     task_id TEXT NOT NULL REFERENCES tasks (id),
     head TEXT NOT NULL,
     base TEXT NOT NULL,
     decision TEXT CHECK (decision IN ('approved', 'rejected')),
     push TEXT CHECK (push IN ('not-pushed', 'pushed', 'changed')),
     push_failure TEXT,
     CHECK ((decision IS 'approved') = (push IS NOT NULL)),
     CHECK (push_failure IS NULL OR push IS 'not-pushed')
   ) STRICT;
   CREATE INDEX push_holds_by_task ON push_holds (organization_id, task_id);
   -- The owner is asked once per held commits (the use case also takes pushes in turn per task).
   CREATE UNIQUE INDEX push_holds_awaiting ON push_holds (organization_id, task_id, head, base)
     WHERE decision IS NULL;`,
  // What made a push wait, kept with its hold for the owner's screen: the first findings (the
  // domain's PUSH_HOLD_FINDINGS_KEPT) in order, and the count of all. A hold written before this
  // migration has none kept and a count of 0.
  `ALTER TABLE push_holds ADD COLUMN finding_count INTEGER NOT NULL DEFAULT 0
     CHECK (finding_count >= 0);
   CREATE TABLE push_hold_findings (
     escalation_id TEXT NOT NULL REFERENCES push_holds (escalation_id),
     ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
     kind TEXT NOT NULL CHECK (kind IN ('term', 'not-a-file')),
     path TEXT NOT NULL,
     line INTEGER CHECK (line >= 1),
     term TEXT CHECK (term IN ('secrets', 'id-token', 'environment', 'write', 'yaml-escape', 'encoding')),
     text TEXT,
     PRIMARY KEY (escalation_id, ordinal),
     CHECK ((kind = 'term') = (line IS NOT NULL)),
     CHECK ((kind = 'term') = (term IS NOT NULL)),
     CHECK ((kind = 'term') = (text IS NOT NULL))
   ) STRICT;`,
  // A task whose executor reported while its pull request is open waits for that pull request
  // (ADR 0008): `reported_at` and `reported_artifact` hold the latest report until the server's
  // watch sees the pull request merged or closed, which completes the task with that report.
  // The watch's hand-offs of blocked pull requests, and the event that resumes the executor for
  // one (events is rebuilt because SQLite cannot change a CHECK constraint; rowids are kept so
  // the dispatch order stays). The server records its own events and questions as `server`.
  `CREATE TABLE task_pull_requests (
     task_id TEXT PRIMARY KEY REFERENCES tasks (id),
     organization_id TEXT NOT NULL,
     number INTEGER NOT NULL CHECK (number >= 1),
     url TEXT NOT NULL,
     recorded_at INTEGER NOT NULL
   ) STRICT;
   ALTER TABLE tasks ADD COLUMN reported_at INTEGER;
   ALTER TABLE tasks ADD COLUMN reported_artifact TEXT
     CHECK ((reported_at IS NULL) = (reported_artifact IS NULL)
        AND (reported_at IS NULL OR claimed_by IS NOT NULL));
   ALTER TABLE tasks ADD COLUMN pull_request_outcome TEXT
     CHECK (pull_request_outcome IS NULL
        OR (pull_request_outcome IN ('merged', 'closed')
            AND completed_at IS NOT NULL AND reported_at IS NOT NULL));
   CREATE TABLE pull_request_handoffs (
     id TEXT PRIMARY KEY,
     organization_id TEXT NOT NULL,
     task_id TEXT NOT NULL REFERENCES tasks (id),
     cause TEXT NOT NULL CHECK (cause IN ('checks-failed')),
     cause_key TEXT NOT NULL,
     checks TEXT NOT NULL, -- a JSON array of the failing checks' names
     head TEXT NOT NULL,
     handed_at INTEGER NOT NULL,
     run_ended_at INTEGER,
     escalation_id TEXT REFERENCES escalations (id)
   ) STRICT;
   CREATE INDEX pull_request_handoffs_by_task
     ON pull_request_handoffs (organization_id, task_id, handed_at);
   CREATE TABLE events_next (
     id TEXT PRIMARY KEY,
     organization_id TEXT NOT NULL,
     kind TEXT NOT NULL CHECK (kind IN ('unclaimed-task-exists', 'escalation-raised',
                                        'decision-recorded', 'pull-request-blocked')),
     task_id TEXT NOT NULL REFERENCES tasks (id),
     occurred_at INTEGER NOT NULL,
     dispatched_at INTEGER,
     escalation_id TEXT REFERENCES escalations (id),
     handoff_id TEXT REFERENCES pull_request_handoffs (id),
     recorded_by_kind TEXT NOT NULL DEFAULT 'unverified'
       CHECK (recorded_by_kind IN ('owner', 'server', 'agent', 'unverified')),
     recorded_by_agent TEXT,
     recorded_by_role TEXT,
     CHECK ((kind IN ('escalation-raised', 'decision-recorded')) = (escalation_id IS NOT NULL)),
     CHECK ((kind = 'pull-request-blocked') = (handoff_id IS NOT NULL)),
     CHECK ((recorded_by_kind = 'agent') = (recorded_by_agent IS NOT NULL)
        AND (recorded_by_kind = 'agent') = (recorded_by_role IS NOT NULL))
   ) STRICT;
   INSERT INTO events_next (rowid, id, organization_id, kind, task_id, occurred_at, dispatched_at,
                            escalation_id, recorded_by_kind, recorded_by_agent, recorded_by_role)
     SELECT rowid, id, organization_id, kind, task_id, occurred_at, dispatched_at, escalation_id,
            recorded_by_kind, recorded_by_agent, recorded_by_role FROM events;
   DROP TABLE events;
   ALTER TABLE events_next RENAME TO events;
   CREATE INDEX events_undispatched ON events (occurred_at) WHERE dispatched_at IS NULL;`,
  // A pull request that conflicts with its base branch is a cause of its own (ADR 0008), so the
  // hand-offs are rebuilt with the wider CHECK. Their child, events, is rebuilt with them: it is
  // copied to a table that references the new hand-offs before either old table is dropped, so
  // no foreign key is ever left dangling while foreign keys are on (rowids are kept so the
  // dispatch order stays; renaming the new hand-offs updates the new events' reference).
  // The tasks that completed before their pull request was recorded and were looked up once for
  // an open pull request at start-up (ADR 0008 "移行"), so each is looked up only once.
  `CREATE TABLE pull_request_handoffs_next (
     id TEXT PRIMARY KEY,
     organization_id TEXT NOT NULL,
     task_id TEXT NOT NULL REFERENCES tasks (id),
     cause TEXT NOT NULL CHECK (cause IN ('checks-failed', 'merge-conflict')),
     cause_key TEXT NOT NULL,
     checks TEXT NOT NULL, -- a JSON array of the failing checks' names; [] for a conflict
     head TEXT NOT NULL,
     handed_at INTEGER NOT NULL,
     run_ended_at INTEGER,
     escalation_id TEXT REFERENCES escalations (id)
   ) STRICT;
   INSERT INTO pull_request_handoffs_next (rowid, id, organization_id, task_id, cause, cause_key,
                                           checks, head, handed_at, run_ended_at, escalation_id)
     SELECT rowid, id, organization_id, task_id, cause, cause_key, checks, head, handed_at,
            run_ended_at, escalation_id FROM pull_request_handoffs;
   CREATE TABLE events_next (
     id TEXT PRIMARY KEY,
     organization_id TEXT NOT NULL,
     kind TEXT NOT NULL CHECK (kind IN ('unclaimed-task-exists', 'escalation-raised',
                                        'decision-recorded', 'pull-request-blocked')),
     task_id TEXT NOT NULL REFERENCES tasks (id),
     occurred_at INTEGER NOT NULL,
     dispatched_at INTEGER,
     escalation_id TEXT REFERENCES escalations (id),
     handoff_id TEXT REFERENCES pull_request_handoffs_next (id),
     recorded_by_kind TEXT NOT NULL DEFAULT 'unverified'
       CHECK (recorded_by_kind IN ('owner', 'server', 'agent', 'unverified')),
     recorded_by_agent TEXT,
     recorded_by_role TEXT,
     CHECK ((kind IN ('escalation-raised', 'decision-recorded')) = (escalation_id IS NOT NULL)),
     CHECK ((kind = 'pull-request-blocked') = (handoff_id IS NOT NULL)),
     CHECK ((recorded_by_kind = 'agent') = (recorded_by_agent IS NOT NULL)
        AND (recorded_by_kind = 'agent') = (recorded_by_role IS NOT NULL))
   ) STRICT;
   INSERT INTO events_next (rowid, id, organization_id, kind, task_id, occurred_at, dispatched_at,
                            escalation_id, handoff_id, recorded_by_kind, recorded_by_agent,
                            recorded_by_role)
     SELECT rowid, id, organization_id, kind, task_id, occurred_at, dispatched_at, escalation_id,
            handoff_id, recorded_by_kind, recorded_by_agent, recorded_by_role FROM events;
   DROP TABLE events;
   DROP TABLE pull_request_handoffs;
   ALTER TABLE pull_request_handoffs_next RENAME TO pull_request_handoffs;
   ALTER TABLE events_next RENAME TO events;
   CREATE INDEX pull_request_handoffs_by_task
     ON pull_request_handoffs (organization_id, task_id, handed_at);
   CREATE INDEX events_undispatched ON events (occurred_at) WHERE dispatched_at IS NULL;
   CREATE TABLE pull_request_adoption_checks (
     task_id TEXT PRIMARY KEY REFERENCES tasks (id),
     organization_id TEXT NOT NULL,
     checked_at INTEGER NOT NULL
   ) STRICT;`,
  // Comments on a task's pull request (ADR 0008 decision 7). The listed authors' comments are a
  // cause handed to the executor, quoted in `comments`; review threads of authors outside the list
  // who may write are a cause put to the owner only, named (link and logins) in `comments`. The
  // hand-offs are rebuilt with the wider CHECK, and events with them, as in the migration before.
  // The comment marks keep what the executor replied to (and the server's own replies) and the
  // threads named to the owner; the dismissed threads keep, for the owner only, the threads of
  // outsiders who may not write that the server resolved unread (link and logins, never text).
  `CREATE TABLE pull_request_handoffs_next (
     id TEXT PRIMARY KEY,
     organization_id TEXT NOT NULL,
     task_id TEXT NOT NULL REFERENCES tasks (id),
     cause TEXT NOT NULL CHECK (cause IN ('checks-failed', 'merge-conflict', 'review-comments',
                                          'unresolved-threads')),
     cause_key TEXT NOT NULL,
     checks TEXT NOT NULL, -- a JSON array of the failing checks' names; [] for other causes
     comments TEXT NOT NULL DEFAULT '[]', -- a JSON array of the items or threads of the cause
     head TEXT NOT NULL,
     handed_at INTEGER NOT NULL,
     run_ended_at INTEGER,
     escalation_id TEXT REFERENCES escalations (id),
     CHECK (cause <> 'unresolved-threads' OR escalation_id IS NOT NULL)
   ) STRICT;
   INSERT INTO pull_request_handoffs_next (rowid, id, organization_id, task_id, cause, cause_key,
                                           checks, head, handed_at, run_ended_at, escalation_id)
     SELECT rowid, id, organization_id, task_id, cause, cause_key, checks, head, handed_at,
            run_ended_at, escalation_id FROM pull_request_handoffs;
   CREATE TABLE events_next (
     id TEXT PRIMARY KEY,
     organization_id TEXT NOT NULL,
     kind TEXT NOT NULL CHECK (kind IN ('unclaimed-task-exists', 'escalation-raised',
                                        'decision-recorded', 'pull-request-blocked')),
     task_id TEXT NOT NULL REFERENCES tasks (id),
     occurred_at INTEGER NOT NULL,
     dispatched_at INTEGER,
     escalation_id TEXT REFERENCES escalations (id),
     handoff_id TEXT REFERENCES pull_request_handoffs_next (id),
     recorded_by_kind TEXT NOT NULL DEFAULT 'unverified'
       CHECK (recorded_by_kind IN ('owner', 'server', 'agent', 'unverified')),
     recorded_by_agent TEXT,
     recorded_by_role TEXT,
     CHECK ((kind IN ('escalation-raised', 'decision-recorded')) = (escalation_id IS NOT NULL)),
     CHECK ((kind = 'pull-request-blocked') = (handoff_id IS NOT NULL)),
     CHECK ((recorded_by_kind = 'agent') = (recorded_by_agent IS NOT NULL)
        AND (recorded_by_kind = 'agent') = (recorded_by_role IS NOT NULL))
   ) STRICT;
   INSERT INTO events_next (rowid, id, organization_id, kind, task_id, occurred_at, dispatched_at,
                            escalation_id, handoff_id, recorded_by_kind, recorded_by_agent,
                            recorded_by_role)
     SELECT rowid, id, organization_id, kind, task_id, occurred_at, dispatched_at, escalation_id,
            handoff_id, recorded_by_kind, recorded_by_agent, recorded_by_role FROM events;
   DROP TABLE events;
   DROP TABLE pull_request_handoffs;
   ALTER TABLE pull_request_handoffs_next RENAME TO pull_request_handoffs;
   ALTER TABLE events_next RENAME TO events;
   CREATE INDEX pull_request_handoffs_by_task
     ON pull_request_handoffs (organization_id, task_id, handed_at);
   CREATE INDEX events_undispatched ON events (occurred_at) WHERE dispatched_at IS NULL;
   CREATE TABLE pull_request_comment_marks (
     organization_id TEXT NOT NULL,
     task_id TEXT NOT NULL REFERENCES tasks (id),
     mark TEXT NOT NULL CHECK (mark IN ('handled', 'asked')),
     key TEXT NOT NULL,
     marked_at INTEGER NOT NULL,
     PRIMARY KEY (organization_id, task_id, mark, key)
   ) STRICT;
   CREATE TABLE pull_request_dismissed_threads (
     organization_id TEXT NOT NULL,
     task_id TEXT NOT NULL REFERENCES tasks (id),
     thread_id TEXT NOT NULL,
     url TEXT NOT NULL,
     authors TEXT NOT NULL, -- a JSON array of logins
     resolved_at INTEGER NOT NULL,
     PRIMARY KEY (organization_id, task_id, thread_id)
   ) STRICT;`,
  // Merging (ADR 0008 decisions 25-27). What only the owner can give for a pull request to be
  // merged (a code owner's approval, a required review, the latest base, ...) is a cause put to
  // the owner only, its reasons in `reasons`; the hand-offs are rebuilt with the wider CHECK, and
  // events with them, as in the migrations before. A pull request the server closed because its
  // change was in the base already is `closed`, with why in `pull_request_closed_as`.
  `ALTER TABLE tasks ADD COLUMN pull_request_closed_as TEXT
     CHECK (pull_request_closed_as IS NULL
        OR (pull_request_closed_as = 'already-in-base' AND pull_request_outcome = 'closed'));
   CREATE TABLE pull_request_handoffs_next (
     id TEXT PRIMARY KEY,
     organization_id TEXT NOT NULL,
     task_id TEXT NOT NULL REFERENCES tasks (id),
     cause TEXT NOT NULL CHECK (cause IN ('checks-failed', 'merge-conflict', 'review-comments',
                                          'unresolved-threads', 'merge-requirements')),
     cause_key TEXT NOT NULL,
     checks TEXT NOT NULL, -- a JSON array of the failing checks' names; [] for other causes
     comments TEXT NOT NULL DEFAULT '[]', -- a JSON array of the items or threads of the cause
     reasons TEXT NOT NULL DEFAULT '[]', -- a JSON array of the merge requirements of the cause
     head TEXT NOT NULL,
     handed_at INTEGER NOT NULL,
     run_ended_at INTEGER,
     escalation_id TEXT REFERENCES escalations (id),
     CHECK (cause NOT IN ('unresolved-threads', 'merge-requirements') OR escalation_id IS NOT NULL)
   ) STRICT;
   INSERT INTO pull_request_handoffs_next (rowid, id, organization_id, task_id, cause, cause_key,
                                           checks, comments, head, handed_at, run_ended_at,
                                           escalation_id)
     SELECT rowid, id, organization_id, task_id, cause, cause_key, checks, comments, head,
            handed_at, run_ended_at, escalation_id FROM pull_request_handoffs;
   CREATE TABLE events_next (
     id TEXT PRIMARY KEY,
     organization_id TEXT NOT NULL,
     kind TEXT NOT NULL CHECK (kind IN ('unclaimed-task-exists', 'escalation-raised',
                                        'decision-recorded', 'pull-request-blocked')),
     task_id TEXT NOT NULL REFERENCES tasks (id),
     occurred_at INTEGER NOT NULL,
     dispatched_at INTEGER,
     escalation_id TEXT REFERENCES escalations (id),
     handoff_id TEXT REFERENCES pull_request_handoffs_next (id),
     recorded_by_kind TEXT NOT NULL DEFAULT 'unverified'
       CHECK (recorded_by_kind IN ('owner', 'server', 'agent', 'unverified')),
     recorded_by_agent TEXT,
     recorded_by_role TEXT,
     CHECK ((kind IN ('escalation-raised', 'decision-recorded')) = (escalation_id IS NOT NULL)),
     CHECK ((kind = 'pull-request-blocked') = (handoff_id IS NOT NULL)),
     CHECK ((recorded_by_kind = 'agent') = (recorded_by_agent IS NOT NULL)
        AND (recorded_by_kind = 'agent') = (recorded_by_role IS NOT NULL))
   ) STRICT;
   INSERT INTO events_next (rowid, id, organization_id, kind, task_id, occurred_at, dispatched_at,
                            escalation_id, handoff_id, recorded_by_kind, recorded_by_agent,
                            recorded_by_role)
     SELECT rowid, id, organization_id, kind, task_id, occurred_at, dispatched_at, escalation_id,
            handoff_id, recorded_by_kind, recorded_by_agent, recorded_by_role FROM events;
   DROP TABLE events;
   DROP TABLE pull_request_handoffs;
   ALTER TABLE pull_request_handoffs_next RENAME TO pull_request_handoffs;
   ALTER TABLE events_next RENAME TO events;
   CREATE INDEX pull_request_handoffs_by_task
     ON pull_request_handoffs (organization_id, task_id, handed_at);
   CREATE INDEX events_undispatched ON events (occurred_at) WHERE dispatched_at IS NULL;`,
];
