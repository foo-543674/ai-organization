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
import { ESCALATION_QUESTION_MAX_LENGTH } from "../../domain/escalation-question.js";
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
  UNEXPLAINED_BLOCK_GRACE_MS,
  type MergeState,
  type PullRequestObservation,
} from "../../domain/pull-request-watch.js";
import type { TaskWork } from "../../application/code-publication.js";
import { replyToTaskComment } from "../../application/publish-task-code.js";
import { parseCommentReplyText } from "../../domain/code-change-text.js";
import {
  formatTarget,
  NO_DISCUSSION,
  parseTarget,
  type PullRequestDiscussion,
  type ReadComment,
} from "../../domain/pull-request-discussion.js";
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

/** The authors whose comments go to the executor in these tests. */
const LISTED = [{ login: "owner" }, { login: "reviewer[bot]" }];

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

/**
 * With `allowsAutoMerge`, whether the repository allows auto-merge (ADR 0009); a string fails the
 * read of the setting.
 */
const setup = async (
  ownerWording: OwnerWording = "ja",
  allowsAutoMerge: boolean | string = true,
) => {
  const db = openDatabase(":memory:");
  let tick = Date.UTC(2026, 11, 18);
  const clock = { now: () => new Date((tick += 1)) };
  let ids = 0;
  const next = (prefix: string) => `${prefix}-${String((ids += 1))}`;
  const notConfigured = () => Promise.resolve(err({ kind: "publication-not-configured" as const }));
  /** What the server wrote on GitHub for the executor's replies, in order. */
  const written: string[] = [];
  /** Who else wrote in a thread, by thread id (the reviewer alone when absent). */
  const threadAuthors = new Map<string, readonly string[]>();
  const self = { login: "aiorg[bot]" };
  let replies = 0;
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
      replyInThread: (_work: TaskWork, _pull: PullRequestRef, threadId: string, text: string) => {
        written.push(`reply ${threadId} ${text}`);
        replies += 1;
        const others = threadAuthors.get(threadId) ?? ["reviewer[bot]"];
        return Promise.resolve(
          ok({
            url: `${pullRequest.url}#discussion_r${String(900 + replies)}`,
            key: `thread-comment:${String(900 + replies)}`,
            authors: [...others.map((login) => ({ login })), self],
            self,
          }),
        );
      },
      commentOnPullRequest: (_work: TaskWork, _pull: PullRequestRef, text: string) => {
        written.push(`comment ${text}`);
        replies += 1;
        return Promise.resolve(
          ok({
            url: `${pullRequest.url}#issuecomment-${String(800 + replies)}`,
            key: `comment:${String(800 + replies)}`,
          }),
        );
      },
      resolveThread: async (_work: TaskWork, threadId: string) => {
        // Whether the reply was marked handled before the thread was resolved (it must not be:
        // the watch would see an unresolved thread with nothing left and ask the owner).
        const marks = await deps.handoffs.commentMarks(org, taskId);
        written.push(`resolve ${threadId}${marks.handled.size > 0 ? " after marking" : ""}`);
        return ok(undefined);
      },
    },
    commentAuthors: LISTED,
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
  /**
   * GitHub's merge state; a string answers a read failure. By default nothing to act on: auto-merge
   * is reserved and GitHub has not worked the state out.
   */
  let mergeState: MergeState | string = {
    draft: false,
    changedFiles: 1,
    status: "unknown",
    review: "none",
    codeOwnerRequested: false,
    autoMergeReserved: true,
  };
  /** What the server did itself to the pull request (reserve, merge, close), in order. */
  const merged: string[] = [];
  let closeFailure: string | undefined;
  /** Whether the repository allows auto-merge; a string fails the read (ADR 0009). */
  let autoMergeSetting: boolean | string = allowsAutoMerge;
  /** How often the watch read the setting, and what it could not read. */
  let autoMergeReads = 0;
  const autoMergeUnread: string[] = [];
  /** The pull request's comments as the reading keeps them; a string answers a read failure. */
  let discussion: PullRequestDiscussion | string = NO_DISCUSSION;
  /** Write access per login; a missing login answers a failure (an unknown account). */
  const access = new Map<string, "write" | "no-write">();
  const accessAsked: string[] = [];
  const resolved: string[] = [];
  const handedOff: PullRequestHandoff[] = [];
  const escalated: PullRequestHandoff[] = [];
  const unread: string[] = [];
  const settled: string[] = [];
  const watch = watchPullRequests({
    ...deps,
    organizationId: org,
    pullRequests: {
      observe: () =>
        Promise.resolve(observation === undefined ? err("GitHub answered 502") : ok(observation)),
      findOpen: () => Promise.reject(new Error("the watch never looks pull requests up")),
      readDiscussion: () =>
        Promise.resolve(typeof discussion === "string" ? err(discussion) : ok(discussion)),
      writeAccessOf: (login) => {
        accessAsked.push(login);
        const answer = access.get(login);
        return Promise.resolve(answer === undefined ? err(`no access of ${login}`) : ok(answer));
      },
      readMergeState: () =>
        Promise.resolve(typeof mergeState === "string" ? err(mergeState) : ok(mergeState)),
    },
    threads: {
      resolve: (id) => {
        resolved.push(id);
        return Promise.resolve(ok(undefined));
      },
    },
    merging: {
      autoMergeAllowed: () => {
        autoMergeReads += 1;
        return Promise.resolve(
          typeof autoMergeSetting === "string" ? err(autoMergeSetting) : ok(autoMergeSetting),
        );
      },
      reserveAutoMerge: () => {
        merged.push("reserve");
        return Promise.resolve(ok(undefined));
      },
      merge: (_pull, head) => {
        merged.push(`merge ${head}`);
        return Promise.resolve(ok(undefined));
      },
      close: () => {
        if (closeFailure !== undefined) return Promise.resolve(err(closeFailure));
        merged.push("close");
        return Promise.resolve(ok(undefined));
      },
    },
    reportAutoMergeUnread: (reason) => autoMergeUnread.push(reason),
    reportMerging: () => undefined,
    handoffIds: { issue: () => next("h") as PullRequestHandoffId },
    reportSettled: (task, dismissed) =>
      settled.push(
        `${task.id} ${dismissed.map(({ thread }) => `${thread.url} ${thread.authors.join(",")}`).join(" ")}`,
      ),
    reportHandedOff: (handoff) => handedOff.push(handoff),
    reportEscalated: (handoff) => escalated.push(handoff),
    reportUnread: (_, reason) => unread.push(reason),
    reportDismissed: () => undefined,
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
  const replyTo = replyToTaskComment(deps);
  const agent = {
    /** What `aiorg reply --to <target> --body-file ...` does. */
    reply: (identity: AgentIdentity, target: string, text: string) => {
      const parsed = parseTarget(target);
      const body = parseCommentReplyText(text);
      if (parsed === undefined || !body.ok) throw new Error(`invalid reply ${target}`);
      return replyTo({ organizationId: org, taskId, identity, target: parsed, text: body.value });
    },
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
    discuss: (value: PullRequestDiscussion | string) => {
      discussion = value;
    },
    /** GitHub's merge state from now on (merged into the current one); a string fails the read. */
    mergeState: (value: Partial<MergeState> | string) => {
      mergeState =
        typeof value === "string"
          ? value
          : ({ ...(typeof mergeState === "string" ? {} : mergeState), ...value } as MergeState);
    },
    merged,
    failClose: (reason: string) => {
      closeFailure = reason;
    },
    /** The repository's auto-merge setting from now on; a string fails the read (ADR 0009). */
    allowAutoMerge: (value: boolean | string) => {
      autoMergeSetting = value;
    },
    autoMergeReads: () => autoMergeReads,
    autoMergeUnread,
    /** Moves the clock on, as time passing between two steps of the watch. */
    advance: (ms: number) => {
      tick += ms;
    },
    access,
    accessAsked,
    resolved,
    settled,
    written,
    threadAuthors,
    deps,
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
          readDiscussion: () => Promise.reject(new Error("the adoption never reads comments")),
          writeAccessOf: () => Promise.reject(new Error("the adoption never reads access")),
          readMergeState: () => Promise.reject(new Error("the adoption never reads merge state")),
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

describe("comments on the task's pull request, sorted by who wrote them (ADR 0008 decision 7)", () => {
  const pending: OpenObservation = {
    state: "open",
    head: head1,
    checks: "pending",
    failedChecks: [],
    conflicts: "no",
  };
  const comment = (id: number, login: string, body?: string): ReadComment => ({
    id,
    author: { login },
    url: `${pullRequest.url}#c${String(id)}`,
    ...(body === undefined ? {} : { body }),
  });

  it("hands the listed authors' comments to the same agent, which replies; the server resolves the thread, and the task completes once merged", async () => {
    const s = await setup();
    await s.run();
    s.discuss({
      threads: [
        {
          id: "T1",
          resolved: false,
          path: "README.md",
          line: 2,
          comments: [comment(11, "reviewer[bot]", "Minor: fix the typo")],
        },
        { id: "T2", resolved: false, comments: [comment(21, "passerby")] },
      ],
      reviews: [],
      comments: [comment(12, "owner", "README の見出しも直して")],
    });
    s.access.set("passerby", "no-write");
    s.acts["pull-request-blocked"] = async (assignment, as) => {
      if (
        assignment.kind !== "pull-request-blocked" ||
        assignment.blocker.kind !== "review-comments"
      )
        throw new Error("expected the comments");
      for (const item of assignment.blocker.items) {
        const replied = await s.agent.reply(as, formatTarget(item.target), "直しました (abc1234)");
        if (!replied.ok) throw new Error(`reply refused: ${replied.error.kind}`);
      }
      await s.agent.report(as, "コメントに対応した");
      return { kind: "finished", output: "" };
    };
    s.observe(pending);
    await s.watch();
    // The outsider's thread was resolved unread; nothing of it reached the hand-off.
    expect(s.resolved).toEqual(["T2"]);
    expect(s.handedOff).toHaveLength(1);
    expect(s.handedOff[0]?.blocker).toEqual({
      kind: "review-comments",
      items: [
        {
          target: { kind: "thread", id: "T1" },
          path: "README.md",
          line: 2,
          comments: [
            {
              key: "thread-comment:11",
              author: "reviewer[bot]",
              url: `${pullRequest.url}#c11`,
              body: "Minor: fix the typo",
            },
          ],
        },
        {
          target: { kind: "comment", id: 12 },
          comments: [
            {
              key: "comment:12",
              author: "owner",
              url: `${pullRequest.url}#c12`,
              body: "README の見出しも直して",
            },
          ],
        },
      ],
    });
    await s.run();
    expect(s.blockedRuns().map((run) => run.agentId)).toEqual(["executor-1"]);
    expect(s.written).toEqual([
      "reply T1 直しました (abc1234)",
      // Resolved before anything was marked handled.
      "resolve T1",
      `comment > ${pullRequest.url}#c12\n\n直しました (abc1234)`,
    ]);
    // GitHub now has T1 resolved, the reply in it, and the server's own conversation comment.
    s.discuss({
      threads: [
        {
          id: "T1",
          resolved: true,
          comments: [
            comment(11, "reviewer[bot]", "Minor: fix the typo"),
            comment(901, "aiorg[bot]"),
          ],
        },
        { id: "T2", resolved: true, comments: [comment(21, "passerby")] },
      ],
      reviews: [],
      comments: [comment(12, "owner", "README の見出しも直して"), comment(802, "aiorg[bot]")],
    });
    await s.watch();
    expect(s.handedOff).toHaveLength(1);
    expect(await s.escalations()).toEqual([]);
    s.observe({ state: "merged" });
    await s.watch();
    expect(await s.task()).toMatchObject({
      state: "completed",
      artifact: "コメントに対応した",
      pullRequest: { outcome: "merged" },
    });
    // The owner hears of the unread thread after the merge: link and author only.
    expect(s.settled).toEqual([`${taskId} ${pullRequest.url}#c21 passerby`]);
  });

  it("keeps the owner's question within its limit however many threads and authors there are", async () => {
    const s = await setup("ja");
    await s.run();
    const logins = Array.from({ length: 8 }, (_, index) => `${"w".repeat(37)}-${String(index)}`);
    s.discuss({
      threads: Array.from({ length: 30 }, (_, thread) => ({
        id: `T${String(thread)}`,
        resolved: false,
        comments: logins.map((login, index) => comment(1000 + thread * 10 + index, login)),
      })),
      reviews: [],
      comments: [],
    });
    for (const login of logins) s.access.set(login, "write");
    s.observe(pending);
    await s.watch();
    const [asked] = await s.escalations();
    expect(asked?.question.length).toBeLessThanOrEqual(ESCALATION_QUESTION_MAX_LENGTH);
    expect(asked?.question).toMatch(/- ほか \d+ 件/);
  });

  it("names a thread of an outsider who may write to the owner once, and never to the executor", async () => {
    const s = await setup("en");
    await s.run();
    s.discuss({
      threads: [{ id: "T1", resolved: false, comments: [comment(31, "colleague")] }],
      reviews: [],
      comments: [],
    });
    s.access.set("colleague", "write");
    s.observe(pending);
    await s.watch();
    await s.run();
    expect(s.blockedRuns()).toEqual([]);
    expect(s.resolved).toEqual([]);
    const [asked] = await s.escalations();
    expect(asked).toMatchObject({ state: "open", raisedBy: "executor-1" });
    expect(asked?.question).toContain(`${pullRequest.url}#c31 (colleague)`);
    expect(asked?.question).toContain("The threads are left open.");
    expect(s.escalated[0]?.blocker.kind).toBe("unresolved-threads");
    // Answered, the same executor goes on with the answer; the same thread is not asked again.
    await s.answer("自分で見て解決する");
    await s.run();
    expect(s.launched.filter((run) => run.kind === "task-resumed")).toHaveLength(1);
    await s.watch();
    expect(await s.escalations()).toHaveLength(1);
    // A new comment in it is asked about again.
    s.discuss({
      threads: [
        {
          id: "T1",
          resolved: false,
          comments: [comment(31, "colleague"), comment(32, "colleague")],
        },
      ],
      reviews: [],
      comments: [],
    });
    await s.watch();
    expect(await s.escalations()).toHaveLength(2);
  });

  it("names a thread to the owner when an outsider's access cannot be read, and says why", async () => {
    const s = await setup();
    await s.run();
    s.discuss({
      threads: [{ id: "T1", resolved: false, comments: [comment(41, "someone[bot]")] }],
      reviews: [],
      comments: [],
    });
    s.observe(pending);
    await s.watch();
    expect(s.accessAsked).toEqual(["someone[bot]"]);
    expect(s.unread).toEqual(["no access of someone[bot]"]);
    expect(s.resolved).toEqual([]);
    expect(s.escalated.map((handoff) => handoff.blocker.kind)).toEqual(["unresolved-threads"]);
  });

  it("leaves open a thread an outsider also wrote in after the reply, for the watch to sort", async () => {
    const s = await setup();
    await s.run();
    s.discuss({
      threads: [
        { id: "T1", resolved: false, comments: [comment(51, "reviewer[bot]", "rename it")] },
      ],
      reviews: [],
      comments: [],
    });
    s.threadAuthors.set("T1", ["reviewer[bot]", "passerby"]);
    s.acts["pull-request-blocked"] = async (_, as) => {
      const replied = await s.agent.reply(as, "thread:T1", "名前を変えました");
      expect(replied).toEqual(
        ok({ url: `${pullRequest.url}#discussion_r901`, thread: "left-open" }),
      );
      return { kind: "finished", output: "" };
    };
    s.observe(pending);
    await s.watch();
    await s.run();
    expect(s.written).toEqual(["reply T1 名前を変えました"]);
    // The reviewer's comment and the reply are handled; the passer-by may not write: resolved unread.
    s.discuss({
      threads: [
        {
          id: "T1",
          resolved: false,
          comments: [
            comment(51, "reviewer[bot]", "rename it"),
            comment(52, "passerby"),
            comment(901, "aiorg[bot]"),
          ],
        },
      ],
      reviews: [],
      comments: [],
    });
    s.access.set("passerby", "no-write");
    await s.watch();
    expect(s.resolved).toEqual(["T1"]);
    expect(s.handedOff).toHaveLength(1);
  });

  it("refuses a reply to anything not handed to the task, and a second reply to the same comment", async () => {
    const s = await setup();
    await s.run();
    s.discuss({ threads: [], reviews: [], comments: [comment(61, "owner", "typo")] });
    const outcomes: string[] = [];
    s.acts["pull-request-blocked"] = async (_, as) => {
      for (const target of ["comment:999", "thread:T9", "comment:61", "comment:61"]) {
        const replied = await s.agent.reply(as, target, "ok");
        outcomes.push(replied.ok ? "replied" : replied.error.kind);
      }
      return { kind: "finished", output: "" };
    };
    s.observe(pending);
    await s.watch();
    await s.run();
    expect(outcomes).toEqual([
      "comment-not-found",
      "comment-not-found",
      "replied",
      "already-replied",
    ]);
  });

  it("asks the owner once the executor left the same comments unanswered too often", async () => {
    const s = await setup();
    await s.run();
    s.discuss({ threads: [], reviews: [], comments: [comment(71, "owner", "typo")] });
    for (let round = 0; round < PULL_REQUEST_FIX_ATTEMPTS_MAX; round += 1) {
      s.observe(pending);
      await s.watch();
      await s.run();
    }
    expect(s.blockedRuns()).toHaveLength(PULL_REQUEST_FIX_ATTEMPTS_MAX);
    await s.watch();
    const [asked] = await s.escalations();
    expect(asked?.question).toContain("遂行役が返信していない、一覧の書き手のコメント:");
    expect(asked?.question).toContain(`- ${pullRequest.url}#c71`);
    expect(asked?.question).not.toContain("typo");
  });

  it("still hands failed checks back when the comments cannot be read", async () => {
    const s = await setup();
    await s.run();
    s.discuss("reading the pull request's comments: HTTP 403");
    s.observe(failing(head1, "gates"));
    await s.watch();
    expect(s.unread).toEqual(["reading the pull request's comments: HTTP 403"]);
    expect(s.handedOff.map((handoff) => handoff.blocker.kind)).toEqual(["checks-failed"]);
  });
});

describe("the merge of the task's pull request (ADR 0008 decisions 25-27)", () => {
  const passed = (head: string): OpenObservation => ({
    state: "open",
    head,
    checks: "success",
    failedChecks: [],
    conflicts: "no",
  });

  it("reserves auto-merge itself, once per head, and completes the task once merged", async () => {
    const s = await setup();
    await s.run();
    s.mergeState({ status: "blocked", autoMergeReserved: false });
    s.observe({ ...passed(head1), checks: "pending" });
    await s.watch();
    await s.watch();
    expect(s.merged).toEqual(["reserve"]);
    s.observe(passed(head2));
    await s.watch();
    expect(s.merged).toEqual(["reserve", "reserve"]);
    s.observe({ state: "merged" });
    await s.watch();
    expect(await s.task()).toMatchObject({
      state: "completed",
      artifact: "最初の報告",
      pullRequest: { ...pullRequest, outcome: "merged" },
    });
  });

  it("merges at its head a pull request GitHub already finds mergeable, once its checks passed", async () => {
    const s = await setup();
    await s.run();
    s.mergeState({ status: "clean", autoMergeReserved: false });
    s.observe({ ...passed(head1), checks: "pending" });
    await s.watch();
    expect(s.merged).toEqual([]);
    s.observe(passed(head1));
    await s.watch();
    expect(s.merged).toEqual([`merge ${head1}`]);
  });

  it("does not reserve or merge while the executor's run on the last hand-off goes on", async () => {
    const s = await setup();
    await s.run();
    s.mergeState({ status: "blocked", autoMergeReserved: false });
    s.observe(failing(head1, "gates"));
    await s.watch();
    expect(s.handedOff).toHaveLength(1);
    s.observe(passed(head2));
    await s.watch();
    expect(s.merged).toEqual([]);
    await s.run();
    await s.watch();
    expect(s.merged).toEqual(["reserve"]);
  });

  it("asks the owner once, in the owner's wording, when a code owner's approval is all the merge waits for", async () => {
    const s = await setup();
    await s.run();
    s.mergeState({ status: "blocked", review: "review-required", codeOwnerRequested: true });
    s.observe(passed(head1));
    await s.watch();
    const [asked] = await s.escalations();
    expect(asked).toMatchObject({ raisedBy: "executor-1", state: "open" });
    expect(asked?.question).toContain("CODEOWNERS の持ち主の承認を待っています。");
    expect(asked?.question).toContain(`PR: #7 ${pullRequest.url}`);
    expect(s.escalated.map((handoff) => handoff.blocker)).toEqual([
      { kind: "merge-requirements", reasons: ["code-owner-review"] },
    ]);
    // Read back from SQLite as it was stored: the screen shows it as the last blocker.
    expect((await s.deps.handoffs.latestOf(org, taskId))?.blocker).toEqual({
      kind: "merge-requirements",
      reasons: ["code-owner-review"],
    });
    expect(s.blockedRuns()).toEqual([]);
    // Answered or not, the same requirement of the same head is not asked again.
    await s.answer("承認しました");
    await s.run();
    await s.watch();
    expect(await s.escalations()).toHaveLength(1);
  });

  it("asks in English when that is the owner's wording", async () => {
    const s = await setup("en");
    await s.run();
    s.mergeState({ status: "behind" });
    s.observe(passed(head1));
    await s.watch();
    const [asked] = await s.escalations();
    expect(asked?.question).toContain(
      "Its base branch moved on, and the rules require the latest base to be merged in",
    );
  });

  it("does not ask about the merge before the checks passed", async () => {
    const s = await setup();
    await s.run();
    s.mergeState({ status: "blocked", review: "review-required" });
    s.observe({ ...passed(head1), checks: "pending" });
    await s.watch();
    expect(await s.escalations()).toEqual([]);
  });

  it("asks about a block nothing explains only once it lasted the grace period on the same head", async () => {
    const s = await setup();
    await s.run();
    s.mergeState({ status: "blocked" });
    s.observe(passed(head1));
    await s.watch();
    s.advance(UNEXPLAINED_BLOCK_GRACE_MS - 1000);
    await s.watch();
    expect(await s.escalations()).toEqual([]);
    s.advance(1000);
    await s.watch();
    const [asked] = await s.escalations();
    expect(asked?.question).toContain("GitHub がマージを止めたままです");
  });

  it("does not use up the grace period while the checks are pending (GitHub says blocked then too)", async () => {
    const s = await setup();
    await s.run();
    s.mergeState({ status: "blocked" });
    s.observe({ ...passed(head1), checks: "pending" });
    await s.watch();
    s.advance(UNEXPLAINED_BLOCK_GRACE_MS * 2);
    await s.watch();
    s.observe(passed(head1));
    await s.watch();
    expect(await s.escalations()).toEqual([]);
    s.advance(UNEXPLAINED_BLOCK_GRACE_MS);
    await s.watch();
    expect(await s.escalations()).toHaveLength(1);
  });

  it("merges an unstable pull request whose check runs all passed (only checks the rules do not require fail)", async () => {
    const s = await setup();
    await s.run();
    s.mergeState({ status: "unstable", autoMergeReserved: false });
    s.observe(passed(head1));
    await s.watch();
    expect(s.merged).toEqual([`merge ${head1}`]);
  });

  it("does not merge itself while a question to the owner is open, but may still reserve auto-merge", async () => {
    const s = await setup();
    s.acts["unclaimed-task-exists"] = async (_, as) => {
      await s.agent.claim(as);
      await s.agent.openPullRequest();
      await s.agent.report(as, "最初の報告");
      await s.agent.ask(as, "続けてよいですか");
      return { kind: "finished", output: "" };
    };
    await s.run();
    s.mergeState({ status: "clean", autoMergeReserved: false });
    s.observe(passed(head1));
    await s.watch();
    expect(s.merged).toEqual([]);
    s.mergeState({ status: "blocked", autoMergeReserved: false });
    await s.watch();
    expect(s.merged).toEqual(["reserve"]);
    await s.answer("続けてください");
    await s.run();
    s.mergeState({ status: "clean", autoMergeReserved: false });
    await s.watch();
    expect(s.merged).toEqual(["reserve", `merge ${head1}`]);
  });

  it("leaves the merge to a repository that does not allow auto-merge: no reservation, no merge, no question (ADR 0009)", async () => {
    const s = await setup("ja", false);
    await s.run();
    s.mergeState({ status: "clean", autoMergeReserved: false });
    s.observe(passed(head1));
    await s.watch();
    s.mergeState({ status: "blocked", review: "review-required", codeOwnerRequested: true });
    await s.watch();
    expect(s.merged).toEqual([]);
    expect(await s.escalations()).toEqual([]);
    s.observe({ state: "merged" });
    await s.watch();
    expect((await s.task())?.state).toBe("completed");
  });

  it("reads the setting once per step and again on the next, following a change (ADR 0009)", async () => {
    const s = await setup("ja", false);
    await s.run();
    s.mergeState({ status: "clean", autoMergeReserved: false });
    s.observe(passed(head1));
    await s.watch();
    expect(s.merged).toEqual([]);
    expect(s.autoMergeReads()).toBe(1);
    s.allowAutoMerge(true);
    await s.watch();
    expect(s.merged).toEqual([`merge ${head1}`]);
    expect(s.autoMergeReads()).toBe(2);
  });

  it("reads the setting once per step however many pull requests are open (ADR 0009)", async () => {
    const s = await setup();
    const other = "t-2" as TaskId;
    const second = openTask({
      id: other,
      organizationId: org,
      request: "CHANGELOG を直して" as RequestText,
      createdAt: new Date(Date.UTC(2026, 11, 18)),
    });
    await s.deps.tasks.open(second, {
      id: "e-second" as EventId,
      organizationId: org,
      recordedBy: { kind: "owner" },
      occurredAt: second.createdAt,
      kind: "unclaimed-task-exists",
      taskId: other,
    });
    // Each first run claims its own task, opens its pull request and reports.
    s.acts["unclaimed-task-exists"] = async (assignment, as) => {
      const id = assignment.event.taskId;
      const claimed = await claimTaskForAgent(s.deps)({
        organizationId: org,
        taskId: id,
        identity: as,
      });
      if (!claimed.ok) throw new Error(`claim refused: ${claimed.error.kind}`);
      await s.deps.tasks.recordPullRequest(
        org,
        id,
        id === taskId
          ? pullRequest
          : { number: 8, url: "https://github.example/octo/fixture/pull/8" },
        new Date(Date.UTC(2026, 11, 18, 1)),
      );
      const reported = await reportTaskResult(s.deps)({
        organizationId: org,
        taskId: id,
        identity: as,
        artifact: "最初の報告" as ArtifactText,
      });
      if (!reported.ok) throw new Error(`report refused: ${reported.error.kind}`);
      return { kind: "finished", output: "" };
    };
    await s.run();
    await s.run();
    const states = await Promise.all(
      [taskId, other].map(async (id) => (await s.deps.tasks.find(org, id))?.state),
    );
    expect(states).toEqual(["awaiting-pull-request", "awaiting-pull-request"]);
    s.observe(passed(head1));
    await s.watch();
    expect(s.autoMergeReads()).toBe(1);
    await s.watch();
    expect(s.autoMergeReads()).toBe(2);
  });

  it("does nothing toward the merge and asks nothing when the setting cannot be read, but still hands back the cause (ADR 0009)", async () => {
    const reason =
      "reading whether the repository allows auto-merge: GitHub refused; the GitHub App may need the Contents: write permission";
    const s = await setup("ja", reason);
    await s.run();
    s.mergeState({ status: "clean", autoMergeReserved: false });
    s.observe(passed(head1));
    await s.watch();
    s.mergeState({ status: "blocked", review: "review-required", codeOwnerRequested: true });
    await s.watch();
    expect(s.merged).toEqual([]);
    expect(await s.escalations()).toEqual([]);
    expect(s.autoMergeUnread).toEqual([reason, reason]);
    s.observe(failing(head1, "gates"));
    await s.watch();
    expect(s.handedOff.map((handoff) => handoff.blocker.kind)).toEqual(["checks-failed"]);
  });

  it("closes a pull request whose change is in the base already, and completes the task with a note", async () => {
    const s = await setup();
    await s.run();
    s.mergeState({ changedFiles: 0, status: "blocked" });
    s.observe(passed(head1));
    // GitHub computes the diff after a push: one read of no change is not enough.
    await s.watch();
    expect(s.merged).toEqual([]);
    expect((await s.task())?.state).toBe("awaiting-pull-request");
    await s.watch();
    expect(s.merged).toEqual(["close"]);
    const task = await s.task();
    expect(task).toMatchObject({
      state: "completed",
      pullRequest: { ...pullRequest, outcome: "already-in-base" },
    });
    expect(task?.state === "completed" ? task.artifact : "").toBe(
      `最初の報告\n\n---\n本体より: PR #7 (${pullRequest.url}) は base のブランチとの差分が無くなりました。変更は既に base に入っていたので、本体が PR を閉じ、Task を完了にしました。`,
    );
    expect(s.settled).toEqual([`${taskId} `]);
  });

  it("closes the emptied pull request also in a repository that does not allow auto-merge, even with a question open", async () => {
    const s = await setup("ja", false);
    s.acts["unclaimed-task-exists"] = async (_, as) => {
      await s.agent.claim(as);
      await s.agent.openPullRequest();
      await s.agent.report(as, "最初の報告");
      await s.agent.ask(as, "続けてよいですか");
      return { kind: "finished", output: "" };
    };
    await s.run();
    s.mergeState({ changedFiles: 0, status: "clean" });
    s.observe(passed(head1));
    await s.watch();
    await s.watch();
    expect(s.merged).toEqual(["close"]);
    expect((await s.task())?.state).toBe("completed");
  });

  it("closes only on two reads in a row of no change, at the same head and with a known state", async () => {
    const s = await setup();
    await s.run();
    s.mergeState({ changedFiles: 0, status: "unknown" });
    s.observe(passed(head1));
    await s.watch();
    await s.watch();
    expect(s.merged).toEqual([]);
    s.mergeState({ changedFiles: 0, status: "blocked" });
    await s.watch();
    s.observe(passed(head2));
    await s.watch();
    s.mergeState({ changedFiles: 1, status: "blocked" });
    await s.watch();
    s.mergeState({ changedFiles: 0, status: "blocked" });
    await s.watch();
    expect(s.merged).toEqual([]);
    expect((await s.task())?.state).toBe("awaiting-pull-request");
    await s.watch();
    expect(s.merged).toEqual(["close"]);
  });

  it("keeps the pull request open when GitHub refuses to close it", async () => {
    const s = await setup();
    await s.run();
    s.mergeState({ changedFiles: 0, status: "blocked" });
    s.observe(passed(head1));
    s.failClose("closing the pull request: HTTP 403");
    await s.watch();
    await s.watch();
    expect((await s.task())?.state).toBe("awaiting-pull-request");
    expect(s.unread).toEqual(["closing the pull request: HTTP 403"]);
  });

  it("goes on without the merge state when GitHub cannot be read for it", async () => {
    const s = await setup();
    await s.run();
    s.mergeState("reading the pull request's merge state: HTTP 502");
    s.observe(failing(head1, "gates"));
    await s.watch();
    expect(s.unread).toEqual(["reading the pull request's merge state: HTTP 502"]);
    expect(s.handedOff.map((handoff) => handoff.blocker.kind)).toEqual(["checks-failed"]);
  });
});
