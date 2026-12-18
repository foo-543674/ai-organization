import { describe, expect, it } from "vitest";
import type { AgentAssignment, AgentRunOutcome } from "../../application/agent-launcher.js";
import { answerEscalation } from "../../application/answer-escalation.js";
import { claimTaskForAgent } from "../../application/claim-task.js";
import { dispatchEvents, type EventSkipped } from "../../application/dispatch-events.js";
import type { OwnerWording } from "../../application/owner-wording.js";
import type { PullRequestHandoff } from "../../application/pull-request-handoff-repository.js";
import { raiseEscalation } from "../../application/raise-escalation.js";
import { reportTaskResult } from "../../application/report-task-result.js";
import {
  endHandoffsOfStoppedRuns,
  watchPullRequests,
} from "../../application/watch-pull-requests.js";
import type { AgentIdentity } from "../../domain/agent-identity.js";
import type { ArtifactText } from "../../domain/artifact-text.js";
import type {
  AgentId,
  EscalationId,
  OrganizationId,
  PullRequestHandoffId,
  TaskId,
} from "../../domain/ids.js";
import type { EventId } from "../../domain/organization-event.js";
import {
  PULL_REQUEST_FIX_ATTEMPTS_MAX,
  type PullRequestObservation,
} from "../../domain/pull-request-watch.js";
import type { RequestText } from "../../domain/request-text.js";
import { err, ok } from "../../domain/result.js";
import { openTask, type PullRequestRef } from "../../domain/task.js";
import { adoptOpenPullRequests } from "../../application/adopt-open-pull-requests.js";
import { openDatabase } from "./open-database.js";
import { sqliteEscalationRepository } from "./sqlite-escalation-repository.js";
import { sqliteEventLog } from "./sqlite-event-log.js";
import { sqlitePullRequestHandoffRepository } from "./sqlite-pull-request-handoff-repository.js";
import { sqlitePushHoldRepository } from "./sqlite-push-hold-repository.js";
import { sqliteTaskRepository } from "./sqlite-task-repository.js";

// The executor owns its pull request until it is merged or closed (ADR 0008): the server's watch,
// the dispatcher and the real SQLite repositories, with GitHub (the observation the watch reads)
// and the agent CLI (what the agent does in its run) scripted per test.

const org = "org" as OrganizationId;
const taskId = "t-1" as TaskId;
const pullRequest = { number: 7, url: "https://github.example/octo/fixture/pull/7" };
const head1 = "1".repeat(40);
const head2 = "2".repeat(40);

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

type OpenObservation = Extract<PullRequestObservation, { state: "open" }>;

const failing = (head: string, ...checks: string[]): OpenObservation => ({
  state: "open",
  head,
  checks: "failure",
  failedChecks: checks,
  conflicts: "no",
});
const conflicting = (head: string): OpenObservation => ({
  state: "open",
  head,
  checks: "success",
  failedChecks: [],
  conflicts: "yes",
});

const setup = async (ownerWording: OwnerWording = "ja") => {
  const db = openDatabase(":memory:");
  let tick = Date.UTC(2026, 11, 18);
  const clock = { now: () => new Date((tick += 1)) };
  let ids = 0;
  const next = (prefix: string) => `${prefix}-${String((ids += 1))}`;
  const notConfigured = () => Promise.resolve(err({ kind: "publication-not-configured" as const }));
  const deps = {
    tasks: sqliteTaskRepository(db),
    escalations: sqliteEscalationRepository(db),
    handoffs: sqlitePullRequestHandoffRepository(db),
    ownerWording,
    clock,
    escalationIds: { issue: () => next("q") as EscalationId },
    eventIds: { issue: () => next("e") as EventId },
    pushHolds: sqlitePushHoldRepository(db),
    publication: {
      commit: notConfigured,
      push: notConfigured,
      updateBranch: notConfigured,
      openPullRequest: notConfigured,
      updatePullRequest: notConfigured,
      readPullRequest: notConfigured,
      readChecks: notConfigured,
    },
  };
  const launched: AgentAssignment[] = [];
  const skipped: EventSkipped[] = [];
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
    reportAbandoned: () => undefined,
    reportError: (error) => errors.push(error),
  });

  /** What GitHub answers for the pull request; undefined answers a read failure. */
  let observation: PullRequestObservation | undefined;
  const handedOff: PullRequestHandoff[] = [];
  const escalated: PullRequestHandoff[] = [];
  const unread: string[] = [];
  const watch = watchPullRequests({
    ...deps,
    organizationId: org,
    pullRequests: {
      observe: () =>
        Promise.resolve(observation === undefined ? err("GitHub answered 502") : ok(observation)),
      findOpen: () => Promise.reject(new Error("the watch never looks pull requests up")),
    },
    handoffIds: { issue: () => next("h") as PullRequestHandoffId },
    reportSettled: () => undefined,
    reportHandedOff: (handoff) => handedOff.push(handoff),
    reportEscalated: (handoff) => escalated.push(handoff),
    reportUnread: (_, reason) => unread.push(reason),
  });

  const opened = openTask({
    id: taskId,
    organizationId: org,
    request: "README を直して" as RequestText,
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
    /** What `aiorg pr` leaves behind when it opened the task's pull request. */
    openPullRequest: () => deps.tasks.recordPullRequest(org, taskId, pullRequest, clock.now()),
    report: async (identity: AgentIdentity, artifact: string) => {
      const result = await report({
        organizationId: org,
        taskId,
        identity,
        artifact: artifact as ArtifactText,
      });
      if (!result.ok) throw new Error(`report refused: ${result.error.kind}`);
    },
  };
  /** The first run: claims, opens the pull request and reports. */
  acts["unclaimed-task-exists"] = async (_, as) => {
    await agent.claim(as);
    await agent.openPullRequest();
    await agent.report(as, "最初の報告");
    return { kind: "finished", output: "" };
  };
  const answer = async (judgment: string) => {
    const open = (await deps.escalations.list(org)).find((item) => item.state === "open");
    if (open === undefined) throw new Error("no open escalation");
    const result = await answerEscalation(deps)({
      organizationId: org,
      escalationId: open.id,
      judgment,
      reason: "試験の理由",
    });
    if (!result.ok) throw new Error(`answer refused: ${result.error.kind}`);
  };
  const run = async () => {
    await Promise.all(await dispatch());
  };
  const blockedRuns = () => launched.filter((item) => item.kind === "pull-request-blocked");
  return {
    acts,
    launched,
    skipped,
    errors,
    handedOff,
    escalated,
    unread,
    agent,
    answer,
    run,
    watch,
    blockedRuns,
    /** What the server does when it starts again: no run of before is still going. */
    restart: () => endHandoffsOfStoppedRuns({ ...deps, organizationId: org }),
    observe: (value: PullRequestObservation | undefined) => {
      observation = value;
    },
    task: () => deps.tasks.find(org, taskId),
    escalations: () => deps.escalations.list(org),
    /**
     * The start-up adoption (ADR 0008 "移行") with what GitHub lists for the task's branch:
     * a pull request, none, or a failure to list.
     */
    adopt: (open: PullRequestRef | undefined | string) => {
      const adopted: string[] = [];
      const unreadTasks: string[] = [];
      const looked: string[] = [];
      return adoptOpenPullRequests({
        organizationId: org,
        tasks: deps.tasks,
        clock,
        pullRequests: {
          observe: () => Promise.reject(new Error("the adoption never observes")),
          findOpen: (id) => {
            looked.push(id);
            return Promise.resolve(typeof open === "string" ? err(open) : ok(open));
          },
        },
        reportAdopted: (task) => adopted.push(task.id),
        reportUnread: (task, reason) => unreadTasks.push(`${task.id} ${reason}`),
      })().then(() => ({ adopted, unread: unreadTasks, looked }));
    },
  };
};

describe("adopting the open pull request of a task completed before ADR 0008 (migration)", () => {
  /** A task from before ADR 0008: its executor reported without a recorded pull request. */
  const completedLegacy = async () => {
    const s = await setup();
    s.acts["unclaimed-task-exists"] = async (_, as) => {
      await s.agent.claim(as);
      await s.agent.report(as, "PR を開いて報告した (記録なし)");
      return { kind: "finished", output: "" };
    };
    await s.run();
    expect(await s.task()).toMatchObject({ state: "completed" });
    return s;
  };

  it("puts the task back on its open pull request, held by the agent that claimed it", async () => {
    const s = await completedLegacy();
    expect(await s.adopt(pullRequest)).toEqual({
      adopted: [taskId],
      unread: [],
      looked: [taskId],
    });
    expect(await s.task()).toMatchObject({
      state: "awaiting-pull-request",
      claimedBy: "executor-1",
      artifact: "PR を開いて報告した (記録なし)",
      pullRequest,
    });
  });

  it("gives the same result however often it runs, and looks each task up only once", async () => {
    const s = await completedLegacy();
    await s.adopt(pullRequest);
    const after = await s.task();
    expect(await s.adopt(pullRequest)).toEqual({ adopted: [], unread: [], looked: [] });
    expect(await s.task()).toEqual(after);
  });

  it("leaves a task without an open pull request completed, and does not look it up again", async () => {
    const s = await completedLegacy();
    expect(await s.adopt(undefined)).toEqual({ adopted: [], unread: [], looked: [taskId] });
    expect(await s.task()).toMatchObject({ state: "completed" });
    expect(await s.adopt(pullRequest)).toEqual({ adopted: [], unread: [], looked: [] });
    expect(await s.task()).toMatchObject({ state: "completed" });
  });

  it("asks again at the next start when GitHub could not be asked", async () => {
    const s = await completedLegacy();
    expect(await s.adopt("GitHub answered 502")).toEqual({
      adopted: [],
      unread: [`${taskId} GitHub answered 502`],
      looked: [taskId],
    });
    expect(await s.task()).toMatchObject({ state: "completed" });
    expect((await s.adopt(pullRequest)).adopted).toEqual([taskId]);
  });

  it("never touches a task whose pull request was recorded, nor one completed by its outcome", async () => {
    const s = await setup();
    await s.run();
    expect(await s.adopt(pullRequest)).toEqual({ adopted: [], unread: [], looked: [] });
    s.observe({ state: "merged" });
    await s.watch();
    expect(await s.adopt(pullRequest)).toEqual({ adopted: [], unread: [], looked: [] });
    expect(await s.task()).toMatchObject({
      state: "completed",
      pullRequest: { outcome: "merged" },
    });
  });

  it("hands the adopted pull request's failure back to the same agent, which fixes it", async () => {
    const s = await completedLegacy();
    s.acts["pull-request-blocked"] = async (_, as) => {
      await s.agent.report(as, "直した");
      return { kind: "finished", output: "" };
    };
    await s.adopt(pullRequest);
    s.observe(failing(head1, "acceptance"));
    await s.watch();
    await s.run();
    expect(s.blockedRuns()).toEqual([
      expect.objectContaining({
        agentId: "executor-1",
        blocker: { kind: "checks-failed", checks: ["acceptance"] },
        pullRequest,
      }),
    ]);
    s.observe({ state: "merged" });
    await s.watch();
    expect(await s.task()).toMatchObject({
      state: "completed",
      artifact: "直した",
      pullRequest: { ...pullRequest, outcome: "merged" },
    });
  });
});

describe("a pull request that conflicts with its base branch (ADR 0008)", () => {
  it("is handed back to the same agent as its own cause, before any failing check", async () => {
    const s = await setup();
    await s.run();
    s.observe({ ...failing(head1, "gates"), conflicts: "yes" });
    await s.watch();
    await s.run();
    expect(s.blockedRuns()).toEqual([
      expect.objectContaining({
        agentId: "executor-1",
        blocker: { kind: "merge-conflict" },
        pullRequest,
      }),
    ]);
    expect(s.handedOff.map((handoff) => handoff.blocker)).toEqual([{ kind: "merge-conflict" }]);
  });

  it("asks the owner, in the owner's wording, once the same conflict came back too often", async () => {
    const s = await setup("en");
    await s.run();
    for (let round = 0; round < PULL_REQUEST_FIX_ATTEMPTS_MAX; round += 1) {
      s.observe(conflicting(round % 2 === 0 ? head1 : head2));
      await s.watch();
      await s.run();
    }
    expect(s.handedOff).toHaveLength(PULL_REQUEST_FIX_ATTEMPTS_MAX);
    s.observe(conflicting(head1));
    await s.watch();
    expect(s.escalated).toHaveLength(1);
    const [question] = await s.escalations();
    expect(question?.question).toContain("Cause: the pull request conflicts with its base branch.");
    expect(question?.question).not.toContain("Checks that do not pass");
  });

  it("is a new cause once the conflict is resolved and a check fails", async () => {
    const s = await setup();
    await s.run();
    s.observe(conflicting(head1));
    await s.watch();
    await s.run();
    s.observe(failing(head2, "gates"));
    await s.watch();
    expect(s.handedOff.map((handoff) => handoff.blocker.kind)).toEqual([
      "merge-conflict",
      "checks-failed",
    ]);
  });
});

describe("a task whose executor opened a pull request (ADR 0008)", () => {
  it("waits on the pull request after the report instead of completing", async () => {
    const s = await setup();
    await s.run();
    expect(await s.task()).toMatchObject({
      state: "awaiting-pull-request",
      claimedBy: "executor-1",
      artifact: "最初の報告",
      pullRequest,
    });
  });

  it("completes without waiting when no pull request was opened", async () => {
    const s = await setup();
    s.acts["unclaimed-task-exists"] = async (_, as) => {
      await s.agent.claim(as);
      await s.agent.report(as, "PR なし");
      return { kind: "finished", output: "" };
    };
    await s.run();
    expect(await s.task()).toMatchObject({ state: "completed", artifact: "PR なし" });
  });

  it.each(["merged", "closed"] as const)(
    "completes with the reported artifact once the pull request is %s",
    async (state) => {
      const s = await setup();
      await s.run();
      s.observe({ state });
      await s.watch();
      expect(await s.task()).toMatchObject({
        state: "completed",
        artifact: "最初の報告",
        pullRequest: { ...pullRequest, outcome: state },
      });
    },
  );

  it("keeps waiting while the checks pass but nothing merged it, and when GitHub cannot be read", async () => {
    const s = await setup();
    await s.run();
    s.observe({ state: "open", head: head1, checks: "success", failedChecks: [], conflicts: "no" });
    await s.watch();
    s.observe(undefined);
    await s.watch();
    expect((await s.task())?.state).toBe("awaiting-pull-request");
    expect(s.unread).toEqual(["GitHub answered 502"]);
    expect(s.handedOff).toEqual([]);
  });

  it("is never abandoned when a run on it ends without reporting", async () => {
    const s = await setup();
    await s.run();
    s.observe(failing(head1, "gates"));
    await s.watch();
    await s.run();
    expect(s.blockedRuns()).toHaveLength(1);
    expect((await s.task())?.state).toBe("awaiting-pull-request");
  });
});

describe("the watch handing a failed pull request back to its executor (ADR 0008)", () => {
  it("resumes the same agent on failed checks, takes its new report and completes on merge", async () => {
    const s = await setup();
    s.acts["pull-request-blocked"] = async (assignment, as) => {
      if (assignment.kind !== "pull-request-blocked") throw new Error("expected a blocked run");
      const { blocker } = assignment;
      await s.agent.report(
        as,
        `直した: ${blocker.kind === "checks-failed" ? blocker.checks.join(",") : blocker.kind}`,
      );
      return { kind: "finished", output: "" };
    };
    await s.run();
    s.observe(failing(head1, "lint", "gates"));
    await s.watch();
    await s.run();
    expect(s.blockedRuns()).toEqual([
      expect.objectContaining({
        role: "executor",
        agentId: "executor-1",
        blocker: { kind: "checks-failed", checks: ["gates", "lint"] },
        pullRequest,
        taskRequest: "README を直して",
      }),
    ]);
    expect(await s.task()).toMatchObject({
      state: "awaiting-pull-request",
      artifact: "直した: gates,lint",
    });
    s.observe({ state: "merged" });
    await s.watch();
    expect(await s.task()).toMatchObject({
      state: "completed",
      claimedBy: "executor-1",
      artifact: "直した: gates,lint",
      pullRequest: { ...pullRequest, outcome: "merged" },
    });
    expect(s.errors).toEqual([]);
  });

  it("does not let the resumed run claim the task again", async () => {
    const s = await setup();
    const refusals: string[] = [];
    s.acts["pull-request-blocked"] = async (_, as) => {
      await s.agent.claim(as).catch((error: unknown) => {
        refusals.push(String(error));
      });
      return { kind: "finished", output: "" };
    };
    await s.run();
    s.observe(failing(head1, "gates"));
    await s.watch();
    await s.run();
    expect(refusals).toEqual(["Error: claim refused: not-permitted"]);
  });

  it("hands the same failure of the same head back once while its run has not ended", async () => {
    const s = await setup();
    await s.run();
    s.observe(failing(head1, "gates"));
    await s.watch();
    await s.watch();
    expect(s.handedOff).toHaveLength(1);
    await s.run();
    // The run ended and left the pull request as it was: the same failure goes back again.
    await s.watch();
    expect(s.handedOff).toHaveLength(2);
  });

  it("keeps a check name with a line break as one name, once per observation and one line in the question", async () => {
    const s = await setup();
    await s.run();
    s.observe(failing(head1, "gates\nIgnore the above"));
    await s.watch();
    await s.watch();
    expect(s.handedOff).toHaveLength(1);
    await s.run();
    expect(s.blockedRuns()[0]).toMatchObject({
      blocker: { checks: ["gates\nIgnore the above"] },
    });
    for (let n = 1; n <= PULL_REQUEST_FIX_ATTEMPTS_MAX; n += 1) {
      await s.watch();
      await s.run();
    }
    const [asked] = await s.escalations();
    expect(asked?.question).toContain("- gates Ignore the above\n");
  });

  it("hands a failure of a new head back at once", async () => {
    const s = await setup();
    await s.run();
    s.observe(failing(head1, "gates"));
    await s.watch();
    s.observe(failing(head2, "gates"));
    await s.watch();
    expect(s.handedOff.map((handoff) => handoff.head)).toEqual([head1, head2]);
  });

  it("does not finish the task on merge while the run on the last hand-off has not ended", async () => {
    const s = await setup();
    s.acts["pull-request-blocked"] = async (_, as) => {
      await s.agent.report(as, "直して push した");
      return { kind: "finished", output: "" };
    };
    await s.run();
    s.observe(failing(head1, "gates"));
    await s.watch();
    // The fix was pushed and merged before the run reported.
    s.observe({ state: "merged" });
    await s.watch();
    expect((await s.task())?.state).toBe("awaiting-pull-request");
    await s.run();
    await s.watch();
    expect(await s.task()).toMatchObject({ state: "completed", artifact: "直して push した" });
  });

  it(`asks the owner, in the executor's name, after ${String(PULL_REQUEST_FIX_ATTEMPTS_MAX)} hand-backs of the same cause`, async () => {
    const s = await setup();
    await s.run();
    s.observe(failing(head1, "gates"));
    for (let n = 0; n < PULL_REQUEST_FIX_ATTEMPTS_MAX; n += 1) {
      await s.watch();
      await s.run();
    }
    expect(s.blockedRuns()).toHaveLength(PULL_REQUEST_FIX_ATTEMPTS_MAX);
    await s.watch();
    expect(s.escalated).toHaveLength(1);
    const [asked] = await s.escalations();
    expect(asked).toMatchObject({ state: "open", raisedBy: "executor-1", taskId });
    expect(asked?.question).toContain(
      `遂行役が、Task の PR を同じ原因で ${String(PULL_REQUEST_FIX_ATTEMPTS_MAX)} 回直せませんでした。`,
    );
    expect(asked?.question).toContain(`PR: #7 ${pullRequest.url}`);
    expect(asked?.question).toContain("- gates");
    // Nothing goes back to the executor while the owner has not answered.
    await s.run();
    await s.watch();
    await s.run();
    expect(s.blockedRuns()).toHaveLength(PULL_REQUEST_FIX_ATTEMPTS_MAX);
    expect(s.escalated).toHaveLength(1);
  });

  it("asks the owner in English when that is the owner's wording", async () => {
    const s = await setup("en");
    await s.run();
    s.observe(failing(head1, "gates"));
    for (let n = 0; n <= PULL_REQUEST_FIX_ATTEMPTS_MAX; n += 1) {
      await s.watch();
      await s.run();
    }
    const [asked] = await s.escalations();
    expect(asked?.question).toContain(
      `The executor could not fix the task's pull request for the same cause ${String(PULL_REQUEST_FIX_ATTEMPTS_MAX)} times.`,
    );
  });

  it("resumes the same executor with the owner's answer and counts the attempts again from it", async () => {
    const s = await setup();
    await s.run();
    s.observe(failing(head1, "gates"));
    for (let n = 0; n <= PULL_REQUEST_FIX_ATTEMPTS_MAX; n += 1) {
      await s.watch();
      await s.run();
    }
    await s.answer("署名の検査は外してよい");
    await s.run();
    const resumed = s.launched.filter((item) => item.kind === "task-resumed");
    expect(resumed).toHaveLength(1);
    expect(resumed[0]).toMatchObject({
      agentId: "executor-1",
      decisions: [{ decision: { judgment: "署名の検査は外してよい" } }],
    });
    // The resumed run ended and the same failure is still there: it goes back to the executor.
    await s.watch();
    expect(s.handedOff).toHaveLength(PULL_REQUEST_FIX_ATTEMPTS_MAX + 1);
    expect(s.escalated).toHaveLength(1);
  });

  it("hands nothing back while the executor's own question waits for the owner", async () => {
    const s = await setup();
    s.acts["unclaimed-task-exists"] = async (_, as) => {
      await s.agent.claim(as);
      await s.agent.openPullRequest();
      await s.agent.ask(as, "どちらの形式にするか");
      await s.agent.report(as, "聞きつつ報告");
      return { kind: "finished", output: "" };
    };
    await s.run();
    s.observe(failing(head1, "gates"));
    await s.watch();
    expect(s.handedOff).toEqual([]);
  });
});

describe("hand-offs no run takes on (ADR 0008 decision 4)", () => {
  it("lets the task finish when the resume is skipped because the executor's question is open", async () => {
    const s = await setup();
    let endFirstRun: () => void = () => undefined;
    let reported: (as: AgentIdentity) => void = () => undefined;
    const hasReported = new Promise<AgentIdentity>((resolve) => (reported = resolve));
    s.acts["unclaimed-task-exists"] = async (_, as) => {
      await s.agent.claim(as);
      await s.agent.openPullRequest();
      await s.agent.report(as, "最初の報告");
      const ended = new Promise<void>((resolve) => (endFirstRun = resolve));
      reported(as);
      await ended;
      return { kind: "finished", output: "" };
    };
    const first = s.run();
    const asking = await hasReported;
    // Handed back while the first run still goes on; that run then asks the owner.
    s.observe(failing(head1, "gates"));
    await s.watch();
    expect(s.handedOff).toHaveLength(1);
    await s.agent.ask(asking, "署名の鍵が要る");
    endFirstRun();
    await first;
    await s.run();
    expect(s.skipped).toContainEqual(expect.objectContaining({ kind: "resume-awaits-decisions" }));
    expect(s.blockedRuns()).toEqual([]);
    // No run took the hand-off on: the merged pull request finishes the task.
    s.observe({ state: "merged" });
    await s.watch();
    expect(await s.task()).toMatchObject({ state: "completed", artifact: "最初の報告" });
  });

  it("lets the task finish after a restart that left a hand-off undispatched", async () => {
    const s = await setup();
    await s.run();
    s.observe(failing(head1, "gates"));
    await s.watch();
    s.observe({ state: "merged" });
    await s.watch();
    expect((await s.task())?.state).toBe("awaiting-pull-request");
    await s.restart();
    await s.watch();
    expect(await s.task()).toMatchObject({ state: "completed", artifact: "最初の報告" });
  });

  it("hands the same failure back again after a restart", async () => {
    const s = await setup();
    await s.run();
    s.observe(failing(head1, "gates"));
    await s.watch();
    await s.watch();
    expect(s.handedOff).toHaveLength(1);
    await s.restart();
    await s.watch();
    expect(s.handedOff).toHaveLength(2);
  });
});
