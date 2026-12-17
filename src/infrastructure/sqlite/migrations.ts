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
];
