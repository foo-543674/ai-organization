import { describe, expect, it } from "vitest";
import { dispatchEvents, type EventSkipped } from "../../application/dispatch-events.js";
import type { AgentAssignment } from "../../application/agent-launcher.js";
import type { EventId } from "../../domain/organization-event.js";
import { openDatabase } from "./open-database.js";
import { sqliteEscalationRepository } from "./sqlite-escalation-repository.js";
import { sqliteEventLog } from "./sqlite-event-log.js";
import { sqlitePullRequestHandoffRepository } from "./sqlite-pull-request-handoff-repository.js";
import { sqlitePushHoldRepository } from "./sqlite-push-hold-repository.js";
import { sqliteTaskRepository } from "./sqlite-task-repository.js";
import type { ArtifactText } from "../../domain/artifact-text.js";
import type { DecisionJudgment } from "../../domain/decision-judgment.js";
import type { DecisionReason } from "../../domain/decision-reason.js";
import type { EscalationQuestion } from "../../domain/escalation-question.js";
import type { AgentId, EscalationId, OrganizationId, TaskId } from "../../domain/ids.js";
import type { RequestText } from "../../domain/request-text.js";
import { openTask, type ClaimedTask } from "../../domain/task.js";

const at = new Date(0);
const agent = "a" as AgentId;
const org = "org" as OrganizationId;
const task = openTask({
  id: "t" as TaskId,
  organizationId: org,
  request: "compare" as RequestText,
  createdAt: at,
});
const claimed: ClaimedTask = { ...task, state: "claimed", claimedBy: agent, claimedAt: at };
const completed = {
  ...claimed,
  state: "completed" as const,
  completedAt: at,
  artifact: "done" as ArtifactText,
};
const facts = {
  id: "q" as EscalationId,
  question: "which?" as EscalationQuestion,
  raisedAt: at,
};
const open = {
  ...facts,
  state: "open" as const,
  organizationId: org,
  taskId: task.id,
  raisedBy: agent,
};
const answer = { judgment: "A" as DecisionJudgment, reason: "fast" as DecisionReason };
const answered = { ...open, state: "answered" as const, decision: { ...answer, decidedAt: at } };

const raised = {
  id: "raised" as EventId,
  organizationId: org,
  taskId: task.id,
  escalationId: open.id,
  recordedBy: { kind: "agent", agentId: agent, role: "executor" } as const,
  occurredAt: at,
  kind: "escalation-raised" as const,
};
const recorded = {
  ...raised,
  recordedBy: { kind: "owner" } as const,
  kind: "decision-recorded" as const,
  id: "recorded" as EventId,
};

const setup = async () => {
  const db = openDatabase(":memory:");
  const tasks = sqliteTaskRepository(db);
  const events = sqliteEventLog(db);
  const escalations = sqliteEscalationRepository(db);
  await tasks.open(task, {
    id: "new" as EventId,
    organizationId: org,
    taskId: task.id,
    recordedBy: { kind: "owner" as const },
    occurredAt: at,
    kind: "unclaimed-task-exists",
  });
  await events.takeNextUndispatched(at);
  const handoffs = sqlitePullRequestHandoffRepository(db);
  return { db, tasks, events, escalations, handoffs };
};

describe("sqliteEscalationRepository", () => {
  it("checks the current claim and completion before writing", async () => {
    const { tasks, events, escalations } = await setup();
    expect(await escalations.raise(open, raised)).toEqual({
      ok: false,
      error: { kind: "not-claimed" },
    });
    await tasks.recordClaim(claimed);
    expect(await escalations.raise({ ...open, raisedBy: "b" as AgentId }, raised)).toEqual({
      ok: false,
      error: { kind: "claimed-by-another-agent", claimedBy: agent },
    });
    await tasks.recordReport(completed);
    expect(await escalations.raise(open, raised)).toEqual({
      ok: false,
      error: { kind: "already-completed" },
    });
    expect(await escalations.list(org)).toEqual([]);
    expect(await events.takeNextUndispatched(at)).toBeUndefined();
  });

  it("stores a held push with its escalation and decides it with the answer, or not at all", async () => {
    const { db, tasks, escalations } = await setup();
    const holds = sqlitePushHoldRepository(db);
    await tasks.recordClaim(claimed);
    const hold = {
      state: "awaiting" as const,
      escalationId: open.id,
      organizationId: org,
      taskId: task.id,
      agentId: agent,
      head: "h",
      base: "b",
      // The findings keep their order and both shapes; the count includes those not kept.
      findings: [
        {
          kind: "term" as const,
          path: ".github/workflows/ci.yml",
          line: 7,
          term: "secrets" as const,
          text: "token: ${{ secrets.NPM }}",
        },
        { kind: "not-a-file" as const, path: ".github/actions/x" },
        {
          kind: "term" as const,
          path: "action.yml",
          line: 1,
          term: "yaml-escape" as const,
          text: '"\\x41"',
        },
      ],
      findingCount: 5,
    };
    await expect(
      escalations.raise(open, raised, { ...hold, taskId: "x" as TaskId }),
    ).rejects.toThrow();
    expect(await escalations.list(org)).toEqual([]);
    expect(await escalations.raise(open, raised, hold)).toMatchObject({ ok: true });
    expect(await holds.latestFor(org, task.id)).toEqual(hold);
    expect(await holds.list(org)).toEqual([hold]);
    expect(await holds.list("other" as OrganizationId)).toEqual([]);
    expect(await holds.tasksWithPendingPush(org)).toEqual([task.id]);
    // A second awaiting hold of the same commits is a bug (the use case asks once): not stored.
    const second = "q2" as EscalationId;
    await expect(
      escalations.raise(
        { ...open, id: second },
        { ...raised, id: "raised-2" as EventId, escalationId: second },
        { ...hold, escalationId: second },
      ),
    ).rejects.toThrow();
    expect(await escalations.list(org)).toHaveLength(1);
    // An answer without the push decision is a bug: nothing is written.
    await expect(escalations.recordAnswer(answered, recorded)).rejects.toThrow();
    expect(await escalations.find(org, open.id)).toMatchObject({ state: "open" });
    expect(await holds.recordPush(org, open.id, { kind: "pushed" })).toBe(false);
    expect(await escalations.recordAnswer(answered, recorded, "approved")).toMatchObject({
      ok: true,
    });
    expect(await holds.find(org, open.id)).toEqual({
      ...hold,
      state: "approved",
      push: { kind: "not-pushed" },
    });
    expect(await holds.recordPush(org, open.id, { kind: "not-pushed", failure: "x" })).toBe(true);
    expect(await holds.find(org, open.id)).toMatchObject({
      push: { kind: "not-pushed", failure: "x" },
    });
    // Awaiting, then approved and not pushed: the task's worktree is still needed (F-0003).
    expect(await holds.tasksWithPendingPush(org)).toEqual([task.id]);
    expect(await holds.tasksWithPendingPush("other" as OrganizationId)).toEqual([]);
    expect(await holds.recordPush(org, open.id, { kind: "pushed" })).toBe(true);
    expect(await holds.tasksWithPendingPush(org)).toEqual([]);
    // Pushed is final.
    expect(await holds.recordPush(org, open.id, { kind: "changed" })).toBe(false);
    expect(await holds.find(org, open.id)).toMatchObject({ push: { kind: "pushed" } });
  });

  it("does not decide a push on an escalation that holds none", async () => {
    const { tasks, escalations } = await setup();
    await tasks.recordClaim(claimed);
    await escalations.raise(open, raised);
    await expect(escalations.recordAnswer(answered, recorded, "rejected")).rejects.toThrow();
    expect(await escalations.find(org, open.id)).toMatchObject({ state: "open" });
  });

  it("does not raise, find or answer across organizations", async () => {
    const { tasks, escalations } = await setup();
    const organizationId = "other" as OrganizationId;
    await tasks.recordClaim(claimed);
    const missing = { ok: false, error: { kind: "not-found" } };
    const foreign = { ...open, organizationId };
    expect(await escalations.raise(foreign, { ...raised, organizationId })).toEqual(missing);
    await escalations.raise(open, raised);
    expect(await escalations.find(organizationId, open.id)).toBeUndefined();
    const attempt = { ...answered, organizationId };
    const event = { ...recorded, organizationId };
    expect(await escalations.recordAnswer(attempt, event)).toEqual(missing);
    expect(await escalations.find(org, open.id)).toEqual(open);
  });

  it("rejects incomplete decisions and missing event references", async () => {
    const { db, tasks, escalations } = await setup();
    await tasks.recordClaim(claimed);
    await escalations.raise(open, raised);
    expect(() => {
      db.exec("UPDATE escalations SET judgment = 'A'");
    }).toThrow();
    expect(() => {
      db.exec("UPDATE escalations SET reason = 'fast', decided_at = 1");
    }).toThrow();
    expect(() => {
      db.exec("UPDATE events SET escalation_id = NULL WHERE id = 'raised'");
    }).toThrow();
    expect(() => {
      db.exec("UPDATE events SET escalation_id = 'q' WHERE id = 'new'");
    }).toThrow();
  });

  it("skips a reference to an escalation outside the event's organization", async () => {
    const deps = await setup();
    await deps.tasks.recordClaim(claimed);
    await deps.escalations.raise(open, raised);
    deps.db.exec("UPDATE escalations SET organization_id = 'other'");
    const skipped: EventSkipped[] = [];
    const dispatch = dispatchEvents({
      ...deps,
      agents: { launch: () => Promise.resolve({ kind: "not-configured" }) },
      clock: { now: () => at },
      agentIds: { issue: () => agent },
      reportRun: () => undefined,
      reportSkip: (skip) => skipped.push(skip),
      reportAbandoned: () => undefined,
      reportError: () => undefined,
    });
    expect(await dispatch()).toEqual([]);
    expect(skipped).toEqual([{ kind: "escalation-not-found", event: raised }]);
  });

  it("rolls back each write when its event conflicts", async () => {
    const { tasks, escalations } = await setup();
    await tasks.recordClaim(claimed);
    await expect(escalations.raise(open, { ...raised, id: "new" as EventId })).rejects.toThrow();
    expect(await escalations.list(org)).toEqual([]);
    await escalations.raise(open, raised);
    const conflict = { ...recorded, id: raised.id };
    await expect(escalations.recordAnswer(answered, conflict)).rejects.toThrow();
    expect(await escalations.find(org, open.id)).toEqual(open);
  });

  it("records one decision and announces each transition once", async () => {
    const { tasks, events, escalations } = await setup();
    await tasks.recordClaim(claimed);
    expect(await escalations.raise(open, raised)).toEqual({ ok: true, value: open });
    expect(await escalations.list(org)).toEqual([open]);
    expect(await escalations.list("other" as OrganizationId)).toEqual([]);
    expect(await escalations.recordAnswer(answered, recorded)).toEqual({
      ok: true,
      value: answered,
    });
    expect(await escalations.recordAnswer(answered, recorded)).toEqual({
      ok: false,
      error: { kind: "already-answered" },
    });
    expect(await escalations.list(org)).toEqual([answered]);
    expect(await events.takeNextUndispatched(at)).toEqual(raised);
    expect(await events.takeNextUndispatched(at)).toEqual(recorded);
    expect(await events.takeNextUndispatched(at)).toBeUndefined();
  });

  it("dispatches both events after completion with only the facts known at each step", async () => {
    const deps = await setup();
    await deps.tasks.recordClaim(claimed);
    await deps.escalations.raise(open, raised);
    await deps.tasks.recordReport(completed);
    await deps.escalations.recordAnswer(answered, recorded);
    const skipped: EventSkipped[] = [];
    const runs: AgentAssignment[] = [];
    const dispatch = dispatchEvents({
      ...deps,
      agents: { launch: () => Promise.resolve({ kind: "not-configured" }) },
      clock: { now: () => at },
      agentIds: { issue: () => agent },
      reportRun: (assignment) => runs.push(assignment),
      reportSkip: (skip) => skipped.push(skip),
      reportAbandoned: () => undefined,
      reportError: () => undefined,
    });
    await Promise.all(await dispatch());
    // The task is completed, so the executor that asked is not resumed.
    expect(skipped).toEqual([{ kind: "resume-not-needed", event: recorded }]);
    expect(runs).toMatchObject([
      { role: "front-desk", escalation: open, taskRequest: task.request },
      { role: "context-curator", escalation: answered, taskRequest: task.request },
    ]);
    expect(runs[0]).not.toHaveProperty("escalation.decision");
  });
});
