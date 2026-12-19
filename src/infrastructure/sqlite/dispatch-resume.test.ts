import { describe, expect, it } from "vitest";
import type { AgentAssignment, AgentRunOutcome } from "../../application/agent-launcher.js";
import { answerEscalation } from "../../application/answer-escalation.js";
import { claimTaskForAgent } from "../../application/claim-task.js";
import { dispatchEvents, type EventSkipped } from "../../application/dispatch-events.js";
import { raiseEscalation } from "../../application/raise-escalation.js";
import { reportTaskResult } from "../../application/report-task-result.js";
import type { AgentIdentity } from "../../domain/agent-identity.js";
import type { ArtifactText } from "../../domain/artifact-text.js";
import type { AgentId, EscalationId, OrganizationId, TaskId } from "../../domain/ids.js";
import type { EventId } from "../../domain/organization-event.js";
import type { RequestText } from "../../domain/request-text.js";
import { openTask, type AbandonedTask } from "../../domain/task.js";
import { openDatabase } from "./open-database.js";
import { sqliteEscalationRepository } from "./sqlite-escalation-repository.js";
import { sqliteEventLog } from "./sqlite-event-log.js";
import { sqlitePullRequestHandoffRepository } from "./sqlite-pull-request-handoff-repository.js";
import { sqlitePushHoldRepository } from "./sqlite-push-hold-repository.js";
import { err } from "../../domain/result.js";

const notConfigured = () => Promise.resolve(err({ kind: "publication-not-configured" as const }));
import { sqliteTaskRepository } from "./sqlite-task-repository.js";

// The dispatcher with the real SQLite repositories and a scripted agent in place of the agent
// CLI (the only mocked dependency): what the agent does during its run is given per test.

const org = "org" as OrganizationId;
const taskId = "t-1" as TaskId;

type Act = (assignment: AgentAssignment, as: AgentIdentity) => Promise<AgentRunOutcome>;

const identityOf = (assignment: AgentAssignment): AgentIdentity => {
  const { event } = assignment;
  const facts = { eventId: event.id, taskId: event.taskId };
  return {
    role: assignment.role,
    agentId: assignment.agentId,
    trigger:
      event.kind === "unclaimed-task-exists"
        ? { ...facts, kind: event.kind }
        : event.kind === "pull-request-blocked"
          ? { ...facts, kind: event.kind, handoffId: event.handoffId }
          : { ...facts, kind: event.kind, escalationId: event.escalationId },
  };
};

const setup = async () => {
  const db = openDatabase(":memory:");
  let tick = Date.UTC(2026, 11, 15);
  const clock = { now: () => new Date((tick += 1)) };
  let ids = 0;
  const next = (prefix: string) => `${prefix}-${String((ids += 1))}`;
  const deps = {
    tasks: sqliteTaskRepository(db),
    escalations: sqliteEscalationRepository(db),
    handoffs: sqlitePullRequestHandoffRepository(db),
    ownerWording: "ja" as const,
    clock,
    escalationIds: { issue: () => next("q") as EscalationId },
    eventIds: { issue: () => next("e") as EventId },
    pushHolds: sqlitePushHoldRepository(db),
    // No escalation here holds a push, so nothing is ever published.
    publication: {
      commit: notConfigured,
      push: notConfigured,
      updateBranch: notConfigured,
      openPullRequest: notConfigured,
      updatePullRequest: notConfigured,
      readPullRequest: notConfigured,
      readChecks: notConfigured,
      replyInThread: notConfigured,
      commentOnPullRequest: notConfigured,
      resolveThread: notConfigured,
    },
  };
  const launched: AgentAssignment[] = [];
  const skipped: EventSkipped[] = [];
  const abandoned: AbandonedTask[] = [];
  const errors: unknown[] = [];
  const acts: Partial<Record<AgentAssignment["kind"], Act>> = {};
  const silent = (): Promise<AgentRunOutcome> => Promise.resolve({ kind: "finished", output: "" });
  const dispatch = dispatchEvents({
    ...deps,
    events: sqliteEventLog(db),
    agents: {
      launch: (assignment) => {
        launched.push(assignment);
        return (acts[assignment.kind] ?? silent)(assignment, identityOf(assignment));
      },
    },
    agentIds: { issue: (role) => next(role) as AgentId },
    reportRun: () => undefined,
    reportSkip: (skip) => skipped.push(skip),
    reportAbandoned: (task) => abandoned.push(task),
    reportError: (error) => errors.push(error),
  });
  const opened = openTask({
    id: taskId,
    organizationId: org,
    request: "判断: 形式を決めて" as RequestText,
    createdAt: clock.now(),
  });
  await deps.tasks.open(opened, {
    id: "e-0" as EventId,
    organizationId: org,
    recordedBy: { kind: "owner" },
    occurredAt: opened.createdAt,
    kind: "unclaimed-task-exists",
    taskId,
  });
  const claim = claimTaskForAgent(deps);
  const ask = raiseEscalation(deps);
  const report = reportTaskResult(deps);
  const agent = {
    claim: async (identity: AgentIdentity) => {
      const result = await claim({ organizationId: org, taskId, identity });
      if (!result.ok) throw new Error(`claim refused: ${result.error.kind}`);
    },
    ask: async (identity: AgentIdentity, question: string) => {
      const result = await ask({ organizationId: org, taskId, identity, question });
      if (!result.ok) throw new Error(`escalation refused: ${result.error.kind}`);
    },
    report: (identity: AgentIdentity, artifact: string) =>
      report({ organizationId: org, taskId, identity, artifact: artifact as ArtifactText }),
  };
  const answer = async (judgment: string, reason: string) => {
    const open = (await deps.escalations.list(org)).find((item) => item.state === "open");
    if (open === undefined) throw new Error("no open escalation");
    const result = await answerEscalation(deps)({
      organizationId: org,
      escalationId: open.id,
      judgment,
      reason,
    });
    if (!result.ok) throw new Error(`answer refused: ${result.error.kind}`);
  };
  const run = async () => {
    await Promise.all(await dispatch());
  };
  const task = () => deps.tasks.find(org, taskId);
  return { acts, launched, skipped, abandoned, errors, agent, answer, run, task };
};

describe("dispatchEvents after the executor's run ends", () => {
  it("abandons a task the executor claimed and left without a result or a question", async () => {
    const s = await setup();
    s.acts["unclaimed-task-exists"] = async (_, as) => {
      await s.agent.claim(as);
      return { kind: "finished", output: "I could not read the context files." };
    };
    await s.run();
    const task = await s.task();
    expect(task).toMatchObject({
      state: "abandoned",
      claimedBy: "executor-1",
      runEnding: "ended-without-result",
      outputTail: "I could not read the context files.",
    });
    expect(s.abandoned).toEqual([task]);
  });

  it.each([
    [{ kind: "exited-with-failure", exitCode: 1, output: "boom" }, "failed", "boom"],
    [{ kind: "timed-out", output: "still thinking" }, "timed-out", "still thinking"],
    [
      { kind: "failed-to-start", reason: "spawn claude ENOENT" },
      "not-started",
      "spawn claude ENOENT",
    ],
  ] as const)(
    "abandons the claimed task when the run ends with %o",
    async (outcome, ending, tail) => {
      const s = await setup();
      s.acts["unclaimed-task-exists"] = async (_, as) => {
        await s.agent.claim(as);
        return outcome;
      };
      await s.run();
      expect(await s.task()).toMatchObject({
        state: "abandoned",
        runEnding: ending,
        outputTail: tail,
      });
    },
  );

  it("leaves the task waiting for the owner when the executor asked during its run", async () => {
    const s = await setup();
    s.acts["unclaimed-task-exists"] = async (_, as) => {
      await s.agent.claim(as);
      await s.agent.ask(as, "表と箇条書きのどちらにするか");
      return { kind: "finished", output: "" };
    };
    await s.run();
    expect(await s.task()).toMatchObject({ state: "claimed", claimedBy: "executor-1" });
    expect(s.abandoned).toEqual([]);
  });

  it("leaves a task the executor never claimed unclaimed", async () => {
    const s = await setup();
    await s.run();
    expect((await s.task())?.state).toBe("unclaimed");
    expect(s.abandoned).toEqual([]);
  });

  it("keeps a completed task completed", async () => {
    const s = await setup();
    s.acts["unclaimed-task-exists"] = async (_, as) => {
      await s.agent.claim(as);
      await s.agent.report(as, "雛形");
      return { kind: "finished", output: "" };
    };
    await s.run();
    expect(await s.task()).toMatchObject({ state: "completed", artifact: "雛形" });
  });
});

describe("dispatchEvents resuming a task after the owner's decision", () => {
  const askingExecutor = (s: Awaited<ReturnType<typeof setup>>, questions: number) => {
    s.acts["unclaimed-task-exists"] = async (_, as) => {
      await s.agent.claim(as);
      for (let n = 1; n <= questions; n += 1) await s.agent.ask(as, `質問 ${String(n)}`);
      return { kind: "finished", output: "" };
    };
  };

  it("resumes the same agent with the decision and lets it complete the task", async () => {
    const s = await setup();
    askingExecutor(s, 1);
    s.acts["task-resumed"] = async (assignment, as) => {
      if (assignment.kind !== "task-resumed") throw new Error("expected a resumed run");
      const result = await s.agent.report(
        as,
        `決定に従った: ${assignment.decisions[0]?.decision.judgment ?? ""}`,
      );
      return result.ok
        ? { kind: "finished", output: "" }
        : { kind: "finished", output: result.error.kind };
    };
    await s.run();
    await s.answer("表形式にする", "比べやすいから");
    await s.run();
    const resumed = s.launched.filter((assignment) => assignment.kind === "task-resumed");
    expect(resumed).toHaveLength(1);
    expect(resumed[0]).toMatchObject({
      role: "executor",
      agentId: "executor-1",
      taskRequest: "判断: 形式を決めて",
      decisions: [
        { question: "質問 1", decision: { judgment: "表形式にする", reason: "比べやすいから" } },
      ],
    });
    expect(s.launched.filter((assignment) => assignment.role === "context-curator")).toHaveLength(
      1,
    );
    expect(await s.task()).toMatchObject({
      state: "completed",
      claimedBy: "executor-1",
      artifact: "決定に従った: 表形式にする",
    });
    expect(s.errors).toEqual([]);
  });

  it("does not let the resumed run claim the task again", async () => {
    const s = await setup();
    askingExecutor(s, 1);
    const refusals: string[] = [];
    s.acts["task-resumed"] = async (_, as) => {
      await s.agent.claim(as).catch((error: unknown) => {
        refusals.push(String(error));
      });
      return { kind: "finished", output: "" };
    };
    await s.run();
    await s.answer("A", "速い");
    await s.run();
    expect(refusals).toEqual(["Error: claim refused: not-permitted"]);
  });

  it("waits until every question of the task is answered, then resumes once with all decisions", async () => {
    const s = await setup();
    askingExecutor(s, 2);
    await s.run();
    await s.answer("A", "速い");
    await s.run();
    expect(s.launched.filter((assignment) => assignment.kind === "task-resumed")).toEqual([]);
    expect(s.skipped).toContainEqual(expect.objectContaining({ kind: "resume-awaits-decisions" }));
    await s.answer("B", "安い");
    await s.run();
    const resumed = s.launched.filter((assignment) => assignment.kind === "task-resumed");
    expect(resumed).toHaveLength(1);
    expect(resumed[0]).toMatchObject({
      decisions: [{ decision: { judgment: "A" } }, { decision: { judgment: "B" } }],
    });
  });

  it("abandons a resumed task whose run ends without a result or a new question", async () => {
    const s = await setup();
    askingExecutor(s, 1);
    s.acts["task-resumed"] = () => Promise.resolve({ kind: "finished", output: "done thinking" });
    await s.run();
    await s.answer("A", "速い");
    await s.run();
    expect(await s.task()).toMatchObject({
      state: "abandoned",
      claimedBy: "executor-1",
      runEnding: "ended-without-result",
      outputTail: "done thinking",
    });
  });

  it("keeps a resumed task waiting when the resumed run asks another question", async () => {
    const s = await setup();
    askingExecutor(s, 1);
    s.acts["task-resumed"] = async (_, as) => {
      await s.agent.ask(as, "もう一つ");
      return { kind: "finished", output: "" };
    };
    await s.run();
    await s.answer("A", "速い");
    await s.run();
    expect((await s.task())?.state).toBe("claimed");
  });

  it("does not resume a task that is no longer claimed by the agent that asked", async () => {
    const s = await setup();
    s.acts["unclaimed-task-exists"] = async (_, as) => {
      await s.agent.claim(as);
      await s.agent.ask(as, "質問");
      await s.agent.report(as, "聞いたが自分で決めた");
      return { kind: "finished", output: "" };
    };
    await s.run();
    await s.answer("A", "速い");
    await s.run();
    expect(s.launched.filter((assignment) => assignment.kind === "task-resumed")).toEqual([]);
    expect(s.skipped).toContainEqual(expect.objectContaining({ kind: "resume-not-needed" }));
  });

  it("starts the resumed run only after the asking agent's earlier run ended", async () => {
    const s = await setup();
    let endFirstRun: (outcome: AgentRunOutcome) => void = () => undefined;
    s.acts["unclaimed-task-exists"] = async (_, as) => {
      await s.agent.claim(as);
      await s.agent.ask(as, "質問");
      return new Promise((resolve) => (endFirstRun = resolve));
    };
    s.acts["task-resumed"] = async (_, as) => {
      await s.agent.report(as, "続きをやった");
      return { kind: "finished", output: "" };
    };
    const first = s.run();
    await new Promise((resolve) => setTimeout(resolve, 10));
    await s.answer("A", "速い");
    const second = s.run();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(s.launched.filter((assignment) => assignment.kind === "task-resumed")).toEqual([]);
    endFirstRun({ kind: "finished", output: "" });
    await Promise.all([first, second]);
    expect(s.launched.filter((assignment) => assignment.kind === "task-resumed")).toHaveLength(1);
    expect(await s.task()).toMatchObject({ state: "completed", artifact: "続きをやった" });
  });
});
