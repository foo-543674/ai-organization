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
import {
  openTask,
  type AbandonedTask,
  type CompletedTask,
  type UnclaimedTask,
} from "../../domain/task.js";
import type { AgentOutputTail } from "../../domain/agent-output-tail.js";
import type { EscalationId } from "../../domain/ids.js";
import type { EscalationQuestion } from "../../domain/escalation-question.js";
import { sqliteEscalationRepository } from "./sqlite-escalation-repository.js";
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
    const results = [await first.recordReport(completed), await second.recordReport(completed)];
    expect(results).toEqual([
      { ok: true, value: completed },
      { ok: false, error: { kind: "already-completed" } },
    ]);
  });
});

describe("sqliteTaskRepository with the task's pull request (ADR 0008)", () => {
  const pullRequest = { number: 3, url: "https://github.example/octo/fixture/pull/3" };
  const merged = new Date("2026-12-14T00:05:00Z");
  const awaiting = async (repo: TaskRepository) => {
    await announce(repo, task("t-1"));
    await claimOn(repo, "t-1", alice);
    await repo.recordPullRequest(org, "t-1" as TaskId, pullRequest, at);
    expect((await reportOn(repo, alice)).ok).toBe(true);
    const seen = await repo.find(org, "t-1" as TaskId);
    if (seen?.state !== "awaiting-pull-request") throw new Error("the task should await its PR");
    return seen;
  };

  it("keeps a task reported with its pull request open as awaiting that pull request", async () => {
    const repo = sqliteTaskRepository(openDatabase(":memory:"));
    expect(await awaiting(repo)).toEqual({
      ...task("t-1"),
      state: "awaiting-pull-request",
      claimedBy: alice,
      claimedAt: at,
      reportedAt: done,
      artifact,
      pullRequest,
    });
    expect(await repo.findPullRequest(org, "t-1" as TaskId)).toEqual(pullRequest);
  });

  it("completes the awaiting task with its latest report and the pull request's outcome", async () => {
    const repo = sqliteTaskRepository(openDatabase(":memory:"));
    await awaiting(repo);
    const expected: CompletedTask = {
      ...task("t-1"),
      state: "completed",
      claimedBy: alice,
      claimedAt: at,
      completedAt: merged,
      artifact,
      pullRequest: { ...pullRequest, outcome: "merged" },
    };
    expect(await repo.recordSettlement(expected)).toEqual({ ok: true, value: expected });
    expect(await repo.find(org, "t-1" as TaskId)).toEqual(expected);
  });

  it("lets exactly one of two connections settle the same pull request", async () => {
    const path = tempDbPath();
    const first = sqliteTaskRepository(openDatabase(path));
    const second = sqliteTaskRepository(openDatabase(path));
    const seen = await awaiting(first);
    const settled = {
      ...seen,
      state: "completed" as const,
      completedAt: merged,
      pullRequest: { ...pullRequest, outcome: "closed" as const },
    };
    const results = [await first.recordSettlement(settled), await second.recordSettlement(settled)];
    expect(results.map((result) => result.ok)).toEqual([true, false]);
    expect(results[1]).toEqual({
      ok: false,
      error: { kind: "not-awaiting-pull-request", state: "completed" },
    });
  });

  it("puts the server's note under the latest stored report, even one that came after the task was read", async () => {
    const path = tempDbPath();
    const first = sqliteTaskRepository(openDatabase(path));
    const second = sqliteTaskRepository(openDatabase(path));
    const seen = await awaiting(first);
    // Another connection takes a newer report after the watch read the task.
    const newer = { ...seen, artifact: "新しい報告" as ArtifactText };
    expect((await second.recordReport(newer)).ok).toBe(true);
    const settled = await first.recordSettlement(
      {
        ...seen,
        state: "completed",
        completedAt: merged,
        pullRequest: { ...pullRequest, outcome: "already-in-base" },
      },
      "本体が閉じました",
    );
    expect(settled).toMatchObject({
      ok: true,
      value: {
        artifact: "新しい報告\n\n---\n本体が閉じました",
        pullRequest: { ...pullRequest, outcome: "already-in-base" },
      },
    });
    expect(await second.find(org, "t-1" as TaskId)).toMatchObject({
      artifact: "新しい報告\n\n---\n本体が閉じました",
      pullRequest: { outcome: "already-in-base" },
    });
  });

  it("refuses to abandon a task awaiting its pull request", async () => {
    const repo = sqliteTaskRepository(openDatabase(":memory:"));
    await awaiting(repo);
    const abandoned = await repo.recordAbandonment(
      {
        ...task("t-1"),
        state: "abandoned",
        claimedBy: alice,
        claimedAt: at,
        abandonedAt: merged,
        runEnding: "ended-without-result",
        outputTail: "" as AgentOutputTail,
      },
      at,
    );
    expect(abandoned.ok).toBe(false);
    expect((await repo.find(org, "t-1" as TaskId))?.state).toBe("awaiting-pull-request");
  });
});

describe("sqliteTaskRepository abandonment", () => {
  const started = new Date("2026-12-14T00:01:30Z");
  const stopped = new Date("2026-12-14T00:03:00Z");
  const abandonedBy = (agentId: AgentId): AbandonedTask => ({
    ...task("t-1"),
    state: "abandoned",
    claimedBy: agentId,
    claimedAt: at,
    abandonedAt: stopped,
    runEnding: "failed",
    outputTail: "Permission denied" as AgentOutputTail,
  });
  const askAt = async (db: ReturnType<typeof openDatabase>, raisedAt: Date) => {
    const result = await sqliteEscalationRepository(db).raise(
      {
        id: "q-1" as EscalationId,
        state: "open",
        organizationId: org,
        taskId: "t-1" as TaskId,
        raisedBy: alice,
        question: "どちら?" as EscalationQuestion,
        raisedAt,
      },
      {
        id: "e-q-1" as EventId,
        kind: "escalation-raised",
        organizationId: org,
        taskId: "t-1" as TaskId,
        escalationId: "q-1" as EscalationId,
        recordedBy: { kind: "agent", agentId: alice, role: "executor" },
        occurredAt: raisedAt,
      },
    );
    if (!result.ok) throw new Error("the escalation should be raised");
  };

  it("stores why the run ended and lists the task as abandoned", async () => {
    const repo = sqliteTaskRepository(openDatabase(":memory:"));
    await announce(repo, task("t-1"));
    await claimOn(repo, "t-1", alice);
    expect(await repo.recordAbandonment(abandonedBy(alice), started)).toEqual({
      ok: true,
      value: abandonedBy(alice),
    });
    expect(await repo.list(org)).toEqual([abandonedBy(alice)]);
  });

  it("refuses to abandon a task claimed by another agent", async () => {
    const repo = sqliteTaskRepository(openDatabase(":memory:"));
    await announce(repo, task("t-1"));
    await claimOn(repo, "t-1", alice);
    expect(await repo.recordAbandonment(abandonedBy(bob), started)).toEqual({
      ok: false,
      error: { kind: "claimed-by-another-agent", claimedBy: alice },
    });
  });

  it("refuses to abandon a task whose agent asked the owner during the run", async () => {
    const db = openDatabase(":memory:");
    const repo = sqliteTaskRepository(db);
    await announce(repo, task("t-1"));
    await claimOn(repo, "t-1", alice);
    await askAt(db, started);
    expect(await repo.recordAbandonment(abandonedBy(alice), started)).toEqual({
      ok: false,
      error: { kind: "escalated" },
    });
    expect((await repo.find(org, "t-1" as TaskId))?.state).toBe("claimed");
  });

  it("abandons a task whose agent asked only before the run started", async () => {
    const db = openDatabase(":memory:");
    const repo = sqliteTaskRepository(db);
    await announce(repo, task("t-1"));
    await claimOn(repo, "t-1", alice);
    await askAt(db, new Date(started.getTime() - 1));
    expect((await repo.recordAbandonment(abandonedBy(alice), started)).ok).toBe(true);
  });

  it("refuses a late report and a late question once the task is abandoned", async () => {
    const db = openDatabase(":memory:");
    const repo = sqliteTaskRepository(db);
    await announce(repo, task("t-1"));
    await claimOn(repo, "t-1", alice);
    await repo.recordAbandonment(abandonedBy(alice), started);
    expect(await reportOn(repo, alice)).toEqual({ ok: false, error: { kind: "abandoned" } });
    await expect(askAt(db, stopped)).rejects.toThrow();
  });

  it("lets exactly one of two connections abandon the same task", async () => {
    const path = tempDbPath();
    const first = sqliteTaskRepository(openDatabase(path));
    const second = sqliteTaskRepository(openDatabase(path));
    await announce(first, task("t-1"));
    await claimOn(first, "t-1", alice);
    const results = [
      await first.recordAbandonment(abandonedBy(alice), started),
      await second.recordAbandonment(abandonedBy(alice), started),
    ];
    expect(results).toEqual([
      { ok: true, value: abandonedBy(alice) },
      { ok: false, error: { kind: "abandoned" } },
    ]);
  });

  it("refuses to abandon a task that was completed first", async () => {
    const repo = sqliteTaskRepository(openDatabase(":memory:"));
    await announce(repo, task("t-1"));
    await claimOn(repo, "t-1", alice);
    await reportOn(repo, alice);
    expect(await repo.recordAbandonment(abandonedBy(alice), started)).toEqual({
      ok: false,
      error: { kind: "already-completed" },
    });
  });
});
