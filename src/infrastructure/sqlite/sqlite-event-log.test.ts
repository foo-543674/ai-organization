import { sqliteEscalationRepository } from "./sqlite-escalation-repository.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, expectTypeOf, it } from "vitest";
import type { AgentAssignment, AgentRunOutcome } from "../../application/agent-launcher.js";
import { dispatchEvents, type EventSkipped } from "../../application/dispatch-events.js";
import type { TaskRepository } from "../../application/task-repository.js";
import type { AgentId, OrganizationId, PullRequestHandoffId, TaskId } from "../../domain/ids.js";
import type { EventId } from "../../domain/organization-event.js";
import type { RequestText } from "../../domain/request-text.js";
import { openTask } from "../../domain/task.js";
import { migrations } from "./migrations.js";
import { openDatabase } from "./open-database.js";
import { sqliteEventLog } from "./sqlite-event-log.js";
import { sqlitePullRequestHandoffRepository } from "./sqlite-pull-request-handoff-repository.js";
import { sqliteTaskRepository } from "./sqlite-task-repository.js";

const org = "org" as OrganizationId;
const at = new Date("2026-12-14T00:05:00Z");

const announce = (repo: TaskRepository, id: string, minute: number) => {
  const opened = openTask({
    id: id as TaskId,
    organizationId: org,
    request: `依頼 ${id}` as RequestText,
    createdAt: new Date(Date.UTC(2026, 11, 14, 0, minute)),
  });
  return repo.open(opened, {
    id: `e-${id}` as EventId,
    organizationId: org,
    recordedBy: { kind: "owner" as const },
    occurredAt: opened.createdAt,
    kind: "unclaimed-task-exists",
    taskId: opened.id,
  });
};

const tempDirs: string[] = [];
afterEach(() => {
  tempDirs.splice(0).forEach((dir) => {
    rmSync(dir, { recursive: true, force: true });
  });
});
const tempDbPath = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "aiorg-events-"));
  tempDirs.push(dir);
  return join(dir, "test.sqlite");
};

describe("sqliteEventLog", () => {
  it("excludes unverified recorders from new task announcements", () => {
    type Announcement = Parameters<TaskRepository["open"]>[1];
    expectTypeOf<Announcement["recordedBy"]["kind"]>().toEqualTypeOf<
      "owner" | "server" | "agent"
    >();
  });

  it("hands out events oldest first, each once, then nothing", async () => {
    const db = openDatabase(":memory:");
    const repo = sqliteTaskRepository(db);
    await announce(repo, "t-2", 2);
    await announce(repo, "t-1", 1);
    const log = sqliteEventLog(db);
    expect(() => {
      db.exec("UPDATE events SET recorded_by_kind='agent'");
    }).toThrow();
    expect(() => {
      db.exec("UPDATE events SET recorded_by_role='executor'");
    }).toThrow();
    expect(await log.takeNextUndispatched(at)).toMatchObject({
      taskId: "t-1",
      recordedBy: { kind: "owner" },
    });
    expect((await log.takeNextUndispatched(at))?.taskId).toBe("t-2");
    expect(await log.takeNextUndispatched(at)).toBeUndefined();
  });

  it("hands an event to only one of two connections", async () => {
    const path = tempDbPath();
    const first = openDatabase(path);
    const second = openDatabase(path);
    await announce(sqliteTaskRepository(first), "t-1", 1);
    const taken = [
      await sqliteEventLog(first).takeNextUndispatched(at),
      await sqliteEventLog(second).takeNextUndispatched(at),
    ];
    expect(taken.filter((event) => event !== undefined)).toHaveLength(1);
  });
});

describe("dispatchEvents with the SQLite event table", () => {
  const setup = () => {
    const db = openDatabase(":memory:");
    const tasks = sqliteTaskRepository(db);
    const launched: AgentAssignment[] = [];
    const runs: [AgentAssignment, AgentRunOutcome][] = [];
    const skipped: EventSkipped[] = [];
    const errors: unknown[] = [];
    let outcome: () => Promise<AgentRunOutcome> = () =>
      Promise.resolve({ kind: "finished", output: "" });
    const dispatch = dispatchEvents({
      events: sqliteEventLog(db),
      tasks,
      escalations: sqliteEscalationRepository(db),
      handoffs: sqlitePullRequestHandoffRepository(db),
      agents: {
        launch: (assignment) => {
          launched.push(assignment);
          return outcome();
        },
      },
      agentIds: { issue: (role) => `${role}-1` as AgentId },
      clock: { now: () => at },
      reportRun: (assignment, result) => runs.push([assignment, result]),
      reportSkip: (skip) => skipped.push(skip),
      reportAbandoned: () => undefined,
      reportError: (error) => errors.push(error),
    });
    return {
      tasks,
      dispatch,
      launched,
      runs,
      skipped,
      errors,
      failWith: (next: () => Promise<AgentRunOutcome>) => {
        outcome = next;
      },
    };
  };

  it("starts one executor for a new task, with the owner's request", async () => {
    const s = setup();
    await announce(s.tasks, "t-1", 1);
    await Promise.all(await s.dispatch());
    expect(s.launched).toEqual([
      expect.objectContaining({ role: "executor", agentId: "executor-1", taskRequest: "依頼 t-1" }),
    ]);
    expect(s.runs.map(([, outcome]) => outcome)).toEqual([{ kind: "finished", output: "" }]);
  });

  it("does not start an agent again for an event already dispatched", async () => {
    const s = setup();
    await announce(s.tasks, "t-1", 1);
    await Promise.all(await s.dispatch());
    await Promise.all(await s.dispatch());
    expect(s.launched).toHaveLength(1);
  });

  it("skips the event of a task someone already claimed", async () => {
    const s = setup();
    await announce(s.tasks, "t-1", 1);
    const task = await s.tasks.find(org, "t-1" as TaskId);
    if (task?.state !== "unclaimed") throw new Error("task should be unclaimed");
    await s.tasks.recordClaim({
      ...task,
      state: "claimed",
      claimedBy: "x" as AgentId,
      claimedAt: at,
    });
    await Promise.all(await s.dispatch());
    expect(s.launched).toEqual([]);
    expect(s.skipped).toEqual([expect.objectContaining({ kind: "task-taken", state: "claimed" })]);
  });

  it("reports a failed agent run and keeps dispatching later events", async () => {
    const s = setup();
    s.failWith(() => Promise.resolve({ kind: "exited-with-failure", exitCode: 3, output: "boom" }));
    await announce(s.tasks, "t-1", 1);
    await announce(s.tasks, "t-2", 2);
    await Promise.all(await s.dispatch());
    expect(s.launched).toHaveLength(2);
    expect(s.runs.map(([, outcome]) => outcome.kind)).toEqual([
      "exited-with-failure",
      "exited-with-failure",
    ]);
  });

  it("reports an adapter that rejects as an error instead of crashing", async () => {
    const s = setup();
    s.failWith(() => Promise.reject(new Error("adapter bug")));
    await announce(s.tasks, "t-1", 1);
    await Promise.all(await s.dispatch());
    expect(s.errors).toHaveLength(1);
  });
});

describe("migrations", () => {
  it("preserves pending and dispatched events from version two", async () => {
    const path = tempDbPath();
    const old = new DatabaseSync(path);
    old.exec("CREATE TABLE schema_version (version INTEGER NOT NULL) STRICT");
    old.exec(migrations.slice(0, 2).join("\n"));
    old.exec("INSERT INTO schema_version VALUES (2)");
    old.exec(`INSERT INTO tasks (id,organization_id,request,created_at) VALUES ('t-1','org','first',1),('t-2','org','second',2);
    INSERT INTO events SELECT 'e-' || id,organization_id,'unclaimed-task-exists',id,created_at,NULL FROM tasks`);
    old.exec("UPDATE events SET dispatched_at = 0 WHERE task_id = 't-1'");
    old.close();
    const db = openDatabase(path);
    const events = sqliteEventLog(db);
    expect(await events.takeNextUndispatched(at)).toMatchObject({
      taskId: "t-2",
      recordedBy: { kind: "unverified" },
    });
    expect(await events.takeNextUndispatched(at)).toBeUndefined();
    db.close();
  });

  it("keeps events and their recorders across the migration that added pull request hand-offs", async () => {
    const path = tempDbPath();
    const old = new DatabaseSync(path);
    // The hand-offs came in the migration before the one that added merge conflicts.
    const before = migrations.length - 2;
    old.exec("CREATE TABLE schema_version (version INTEGER NOT NULL) STRICT");
    old.exec(migrations.slice(0, before).join("\n"));
    old.exec(`INSERT INTO schema_version VALUES (${String(before)})`);
    old.exec(`INSERT INTO tasks (id,organization_id,request,created_at) VALUES ('t-1','org','first',1),('t-2','org','second',2);
    INSERT INTO events (id,organization_id,kind,task_id,occurred_at,dispatched_at,recorded_by_kind)
      VALUES ('e-1','org','unclaimed-task-exists','t-1',1,0,'owner'),
             ('e-2','org','unclaimed-task-exists','t-2',2,NULL,'owner')`);
    old.close();
    const db = openDatabase(path);
    const events = sqliteEventLog(db);
    expect(await events.takeNextUndispatched(at)).toMatchObject({
      id: "e-2",
      taskId: "t-2",
      recordedBy: { kind: "owner" },
    });
    expect(await events.takeNextUndispatched(at)).toBeUndefined();
    const tasks = await sqliteTaskRepository(db).list(org);
    expect(tasks.map((task) => [task.id, task.state])).toEqual([
      ["t-1", "unclaimed"],
      ["t-2", "unclaimed"],
    ]);
    db.close();
  });

  it("keeps hand-offs, their events and the dispatch order across the migration that added merge conflicts", async () => {
    const path = tempDbPath();
    const old = new DatabaseSync(path);
    old.exec("PRAGMA foreign_keys = ON");
    const before = migrations.length - 1;
    old.exec("CREATE TABLE schema_version (version INTEGER NOT NULL) STRICT");
    old.exec(migrations.slice(0, before).join("\n"));
    old.exec(`INSERT INTO schema_version VALUES (${String(before)})`);
    old.exec(`INSERT INTO tasks (id,organization_id,request,created_at,claimed_by,claimed_at,
                                 reported_at,reported_artifact)
      VALUES ('t-1','org','first',1,'executor-1',2,3,'done'),('t-2','org','second',2,NULL,NULL,NULL,NULL);
    INSERT INTO task_pull_requests VALUES ('t-1','org',7,'https://github.example/pull/7',3);
    INSERT INTO pull_request_handoffs (id,organization_id,task_id,cause,cause_key,checks,head,handed_at)
      VALUES ('h-1','org','t-1','checks-failed','checks-failed:["gates"]','["gates"]','${"a".repeat(40)}',4);
    INSERT INTO events (id,organization_id,kind,task_id,occurred_at,dispatched_at,handoff_id,recorded_by_kind)
      VALUES ('e-2','org','unclaimed-task-exists','t-2',2,NULL,NULL,'owner'),
             ('e-1','org','pull-request-blocked','t-1',4,NULL,'h-1','server')`);
    old.close();
    const db = openDatabase(path);
    const events = sqliteEventLog(db);
    // Rowids are kept: the event stored first is taken first.
    expect(await events.takeNextUndispatched(at)).toMatchObject({ id: "e-2" });
    expect(await events.takeNextUndispatched(at)).toMatchObject({
      id: "e-1",
      kind: "pull-request-blocked",
      handoffId: "h-1",
      recordedBy: { kind: "server" },
    });
    const handoffs = sqlitePullRequestHandoffRepository(db);
    expect(await handoffs.find(org, "h-1" as PullRequestHandoffId)).toMatchObject({
      taskId: "t-1",
      blocker: { kind: "checks-failed", checks: ["gates"] },
    });
    // The new cause is accepted, and the events still refer to the hand-offs.
    db.exec(`INSERT INTO pull_request_handoffs (id,organization_id,task_id,cause,cause_key,checks,head,handed_at)
      VALUES ('h-2','org','t-1','merge-conflict','merge-conflict','[]','${"b".repeat(40)}',5)`);
    expect(await handoffs.latestOf(org, "t-1" as TaskId)).toMatchObject({
      id: "h-2",
      blocker: { kind: "merge-conflict" },
    });
    expect(() => {
      db.exec(`INSERT INTO events (id,organization_id,kind,task_id,occurred_at,handoff_id,recorded_by_kind)
        VALUES ('e-3','org','pull-request-blocked','t-1',6,'h-missing','server')`);
    }).toThrow(/FOREIGN KEY/);
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    db.close();
  });

  it("keeps tasks stored before completion existed", async () => {
    const path = tempDbPath();
    const old = new DatabaseSync(path);
    old.exec("CREATE TABLE schema_version (version INTEGER NOT NULL) STRICT");
    old.exec(migrations[0] ?? "");
    old.exec("INSERT INTO schema_version (version) VALUES (1)");
    old.exec(
      "INSERT INTO tasks VALUES ('t-1', 'org', '調べて', 0, 'agent-a', 1000), ('t-2', 'org', '比べて', 1, NULL, NULL)",
    );
    old.close();
    const tasks = await sqliteTaskRepository(openDatabase(path)).list(org);
    expect(tasks.map((task) => [task.id, task.state])).toEqual([
      ["t-1", "claimed"],
      ["t-2", "unclaimed"],
    ]);
  });
});
