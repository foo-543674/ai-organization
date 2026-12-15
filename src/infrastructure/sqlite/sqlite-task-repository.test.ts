import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentIdentity } from "../../domain/agent-identity.js";
import type { AgentId, OrganizationId, TaskId } from "../../domain/ids.js";
import type { RequestText } from "../../domain/request-text.js";
import { claimTaskForAgent } from "../../application/claim-task.js";
import type { TaskRepository } from "../../application/task-repository.js";
import type { ArtifactText } from "../../domain/artifact-text.js";
import type { EventId } from "../../domain/organization-event.js";
import { openTask, type UnclaimedTask } from "../../domain/task.js";
import { reportTaskResult } from "../../application/report-task-result.js";
import { migrations } from "./migrations.js";
import { openDatabase } from "./open-database.js";
import { sqliteTaskRepository } from "./sqlite-task-repository.js";

const org = "org" as OrganizationId;
const alice = "agent-a" as AgentId;
const bob = "agent-b" as AgentId;
const task = (id: string, createdAt = new Date("2026-12-14T00:00:00Z")) =>
  openTask({ id: id as TaskId, organizationId: org, request: "調べて" as RequestText, createdAt });
const at = new Date("2026-12-14T00:01:00Z");
const announce = (repo: TaskRepository, opened: UnclaimedTask) =>
  repo.open(opened, {
    id: `e-${opened.id}` as EventId,
    organizationId: opened.organizationId,
    recordedBy: { kind: "owner" as const },
    occurredAt: opened.createdAt,
    kind: "unclaimed-task-exists",
    taskId: opened.id,
  });
/** The identity of an executor started for the task (authorization lets it act only on it). */
const executorOn = (id: string, agentId: AgentId): AgentIdentity => ({
  role: "executor",
  agentId,
  trigger: { kind: "unclaimed-task-exists", eventId: `e-${id}` as EventId, taskId: id as TaskId },
});
const claimOn = (repo: TaskRepository, id: string, agentId: AgentId, organizationId = org) =>
  claimTaskForAgent({ tasks: repo, clock: { now: () => at } })({
    organizationId,
    taskId: id as TaskId,
    identity: executorOn(id, agentId),
  });

const tempDirs: string[] = [];
const tempDbPath = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "aiorg-sqlite-"));
  tempDirs.push(dir);
  return join(dir, "test.sqlite");
};
afterEach(() => {
  tempDirs.splice(0).forEach((dir) => {
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("sqliteTaskRepository", () => {
  it("lists the tasks that were added, keeping their facts", async () => {
    const repo = sqliteTaskRepository(openDatabase(":memory:"));
    await announce(repo, task("t-1"));
    expect(await repo.list(org)).toEqual([task("t-1")]);
  });

  it("lists only the tasks of the requested organization", async () => {
    const repo = sqliteTaskRepository(openDatabase(":memory:"));
    await announce(repo, task("t-1"));
    expect(await repo.list("other" as OrganizationId)).toEqual([]);
  });

  it("records the first claim and reports who claimed it", async () => {
    const repo = sqliteTaskRepository(openDatabase(":memory:"));
    await announce(repo, task("t-1"));
    const result = await claimOn(repo, "t-1", alice);
    expect(result).toEqual({
      ok: true,
      value: { ...task("t-1"), state: "claimed", claimedBy: alice, claimedAt: at },
    });
  });

  it("refuses a second claim and keeps the first agent", async () => {
    const repo = sqliteTaskRepository(openDatabase(":memory:"));
    await announce(repo, task("t-1"));
    await claimOn(repo, "t-1", alice);
    expect(await claimOn(repo, "t-1", bob)).toEqual({
      ok: false,
      error: { kind: "already-claimed", claimedBy: alice },
    });
    const [stored] = await repo.list(org);
    expect(stored?.state === "claimed" && stored.claimedBy).toBe(alice);
  });

  it("reports an unknown task as not found", async () => {
    const repo = sqliteTaskRepository(openDatabase(":memory:"));
    expect(await claimOn(repo, "missing", alice)).toEqual({
      ok: false,
      error: { kind: "not-found" },
    });
  });

  it("lets exactly one of two connections record a claim when both saw the task unclaimed", async () => {
    const path = tempDbPath();
    const first = sqliteTaskRepository(openDatabase(path));
    const second = sqliteTaskRepository(openDatabase(path));
    await announce(first, task("t-1"));
    // Both agents read the task as unclaimed before either writes (the race the UPDATE guards).
    const seenByFirst = await first.find(org, "t-1" as TaskId);
    const seenBySecond = await second.find(org, "t-1" as TaskId);
    if (seenByFirst?.state !== "unclaimed" || seenBySecond?.state !== "unclaimed") {
      throw new Error("both agents should see the task unclaimed");
    }
    const results = [
      await first.recordClaim({
        ...seenByFirst,
        state: "claimed",
        claimedBy: alice,
        claimedAt: at,
      }),
      await second.recordClaim({
        ...seenBySecond,
        state: "claimed",
        claimedBy: bob,
        claimedAt: at,
      }),
    ];
    expect(results.filter((result) => result.ok)).toHaveLength(1);
    expect(results.filter((result) => !result.ok)).toEqual([
      { ok: false, error: { kind: "already-claimed", claimedBy: alice } },
    ]);
  });

  it("does not let an agent claim a task of another organization", async () => {
    const repo = sqliteTaskRepository(openDatabase(":memory:"));
    await announce(repo, task("t-1"));
    expect(await claimOn(repo, "t-1", alice, "other" as OrganizationId)).toEqual({
      ok: false,
      error: { kind: "not-found" },
    });
  });

  it("keeps data and does not reapply migrations when reopened", async () => {
    const path = tempDbPath();
    const db = openDatabase(path);
    await announce(sqliteTaskRepository(db), task("t-1"));
    db.close();
    const reopened = openDatabase(path);
    expect(await sqliteTaskRepository(reopened).list(org)).toEqual([task("t-1")]);
    expect(reopened.prepare("SELECT count(*) AS n FROM schema_version").get()).toEqual({
      n: migrations.length,
    });
  });

  it("stores no task when its announcement cannot be stored", async () => {
    const repo = sqliteTaskRepository(openDatabase(":memory:"));
    await announce(repo, task("t-1"));
    // Same event id again: the event insert fails, so the second task must be rolled back too.
    const second = task("t-2");
    await expect(
      repo.open(second, {
        id: "e-t-1" as EventId,
        organizationId: org,
        recordedBy: { kind: "owner" as const },
        occurredAt: second.createdAt,
        kind: "unclaimed-task-exists",
        taskId: second.id,
      }),
    ).rejects.toThrow();
    expect((await repo.list(org)).map((t) => t.id)).toEqual(["t-1"]);
  });
});

const artifact = "まとめ" as ArtifactText;
const done = new Date("2026-12-14T00:02:00Z");
const reportOn = (repo: TaskRepository, agentId: AgentId) =>
  reportTaskResult({ tasks: repo, clock: { now: () => done } })({
    organizationId: org,
    taskId: "t-1" as TaskId,
    identity: executorOn("t-1", agentId),
    artifact,
  });

describe("sqliteTaskRepository completion", () => {
  it("stores the artifact reported by the agent that claimed the task", async () => {
    const repo = sqliteTaskRepository(openDatabase(":memory:"));
    await announce(repo, task("t-1"));
    await claimOn(repo, "t-1", alice);
    expect((await reportOn(repo, alice)).ok).toBe(true);
    expect(await repo.list(org)).toEqual([
      {
        ...task("t-1"),
        state: "completed",
        claimedBy: alice,
        claimedAt: at,
        completedAt: done,
        artifact,
      },
    ]);
  });

  it("refuses a completion by an agent that did not claim the task", async () => {
    const repo = sqliteTaskRepository(openDatabase(":memory:"));
    await announce(repo, task("t-1"));
    await claimOn(repo, "t-1", alice);
    expect(await reportOn(repo, bob)).toEqual({
      ok: false,
      error: { kind: "claimed-by-another-agent", claimedBy: alice },
    });
  });

  it("lets exactly one of two connections record a completion of the same claimed task", async () => {
    const path = tempDbPath();
    const first = sqliteTaskRepository(openDatabase(path));
    const second = sqliteTaskRepository(openDatabase(path));
    await announce(first, task("t-1"));
    await claimOn(first, "t-1", alice);
    const seen = await first.find(org, "t-1" as TaskId);
    if (seen?.state !== "claimed") throw new Error("the task should be claimed");
    const completed = { ...seen, state: "completed" as const, completedAt: done, artifact };
    const results = [
      await first.recordCompletion(completed),
      await second.recordCompletion(completed),
    ];
    expect(results).toEqual([
      { ok: true, value: completed },
      { ok: false, error: { kind: "already-completed" } },
    ]);
  });
});
