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
];
