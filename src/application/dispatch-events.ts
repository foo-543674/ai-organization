import type { Clock } from "../domain/clock.js";
import type { AnsweredEscalation } from "../domain/escalation.js";
import type { AgentId } from "../domain/ids.js";
import type { EventOf, OrganizationEvent } from "../domain/organization-event.js";
import { isExecutorBlocker, type ExecutorBlocker } from "../domain/pull-request-watch.js";
import { rolesStartingOn } from "../domain/role.js";
import type { AbandonedTask, RunEnding, Task } from "../domain/task.js";
import { abandonTaskWithoutResult } from "./abandon-task-without-result.js";
import type {
  AgentAssignment,
  AgentIdIssuer,
  AgentLauncher,
  AgentRunOutcome,
  AssignmentEvent,
} from "./agent-launcher.js";
import type { EscalationRepository } from "./escalation-repository.js";
import type { EventLog } from "./event-log.js";
import type {
  PullRequestHandoff,
  PullRequestHandoffRepository,
} from "./pull-request-handoff-repository.js";
import type { TaskRepository } from "./task-repository.js";

/** Why an event was taken but no agent was started for it. */
export type EventSkipped =
  | { readonly kind: "escalation-not-found"; readonly event: OrganizationEvent }
  | { readonly kind: "task-not-found"; readonly event: OrganizationEvent }
  | {
      readonly kind: "task-taken";
      readonly state: Exclude<Task["state"], "unclaimed">;
      readonly event: OrganizationEvent;
    }
  | {
      /** The task is no longer claimed by the agent that asked (it finished or was abandoned). */
      readonly kind: "resume-not-needed";
      readonly event: OrganizationEvent;
    }
  | {
      /** The task still has a question the owner has not answered; its answer will resume it. */
      readonly kind: "resume-awaits-decisions";
      readonly event: OrganizationEvent;
    }
  | { readonly kind: "handoff-not-found"; readonly event: OrganizationEvent };

export interface DispatchEventsDeps {
  readonly escalations: EscalationRepository;
  readonly handoffs: PullRequestHandoffRepository;
  readonly events: EventLog;
  readonly tasks: TaskRepository;
  readonly agents: AgentLauncher;
  readonly agentIds: AgentIdIssuer;
  readonly clock: Clock;
  /** Receives how every started agent run ended (including failures to start). */
  readonly reportRun: (assignment: AgentAssignment, outcome: AgentRunOutcome) => void;
  readonly reportSkip: (skipped: EventSkipped) => void;
  /** Receives every task abandoned because its executor's run ended without a result. */
  readonly reportAbandoned: (task: AbandonedTask) => void;
  /** Receives unexpected errors (bugs, broken storage). Agent runs never reject. */
  readonly reportError: (error: unknown) => void;
}

const NOT_CONFIGURED = "No agent is configured for the executor role";

const endingOf = (
  outcome: AgentRunOutcome,
): { readonly runEnding: RunEnding; readonly output: string } => {
  switch (outcome.kind) {
    case "finished":
      return { runEnding: "ended-without-result", output: outcome.output };
    case "exited-with-failure":
      return { runEnding: "failed", output: outcome.output };
    case "timed-out":
      return { runEnding: "timed-out", output: outcome.output };
    case "failed-to-start":
      return { runEnding: "not-started", output: outcome.reason };
    case "not-configured":
      return { runEnding: "not-started", output: NOT_CONFIGURED };
  }
};

/**
 * Hands every undispatched event to the roles that start on it, starting one agent per role.
 * Deterministic (no LLM). Returns the started runs without waiting for them, so a long agent run
 * does not hold back later events; each returned promise settles after its outcome is reported
 * and the task it worked on is settled.
 *
 * An executor works on one task from its claim to its result. When the owner has answered every
 * question it asked, the same agent (the same agent id) resumes the task with the decisions. Runs
 * of one agent never overlap: a resumed run waits for that agent's previous run to end. When an
 * executor's run ends without a result and without a new question, the task is abandoned rather
 * than left claimed by nobody at work.
 *
 * NOTE: provisional — dispatch is at most once. An event whose agent fails is not handed out
 * again; redelivery (and how many times) is undecided and belongs to a later slice.
 */
export const dispatchEvents = (deps: DispatchEventsDeps) => {
  const abandon = abandonTaskWithoutResult(deps);
  /** The last queued run of each agent, so the next run of the same agent starts after it. */
  const lastRunOf = new Map<AgentId, Promise<void>>();

  const inTurn = (agentId: AgentId, run: () => Promise<void>): Promise<void> => {
    const queued = (lastRunOf.get(agentId) ?? Promise.resolve()).then(run).catch(deps.reportError);
    lastRunOf.set(agentId, queued);
    void queued.finally(() => {
      if (lastRunOf.get(agentId) === queued) lastRunOf.delete(agentId);
    });
    return queued;
  };

  const execute = async (assignment: AgentAssignment): Promise<void> => {
    const runStartedAt = deps.clock.now();
    const outcome = await deps.agents.launch(assignment);
    deps.reportRun(assignment, outcome);
    if (assignment.role !== "executor") return;
    // The pull request hand-offs this run took on may go again if it left them as they were.
    await deps.handoffs.markRunEnded(
      assignment.event.organizationId,
      assignment.event.taskId,
      runStartedAt,
      deps.clock.now(),
    );
    // A task awaiting its pull request is never abandoned: the watch goes on with it (ADR 0008).
    const settled = await abandon({
      organizationId: assignment.event.organizationId,
      taskId: assignment.event.taskId,
      agentId: assignment.agentId,
      runStartedAt,
      ...endingOf(outcome),
    });
    if (settled.ok) deps.reportAbandoned(settled.value);
  };

  /** Checked when the run would start: the agent's previous run may have changed the task. */
  const resume = async (event: EventOf<"decision-recorded">, agentId: AgentId): Promise<void> => {
    const task = await deps.tasks.find(event.organizationId, event.taskId);
    // A task awaiting its pull request resumes on the owner's answer too (ADR 0008).
    if (
      (task?.state !== "claimed" && task?.state !== "awaiting-pull-request") ||
      task.claimedBy !== agentId
    ) {
      deps.reportSkip({ kind: "resume-not-needed", event });
      return;
    }
    const asked = (await deps.escalations.list(event.organizationId)).filter(
      (escalation) => escalation.taskId === task.id,
    );
    if (asked.some((escalation) => escalation.state === "open")) {
      deps.reportSkip({ kind: "resume-awaits-decisions", event });
      return;
    }
    // Oldest first, as the work description promises; the repository port fixes no order.
    const decisions = asked
      .filter((escalation): escalation is AnsweredEscalation => escalation.state === "answered")
      .sort((a, b) => a.raisedAt.getTime() - b.raisedAt.getTime());
    await execute({
      role: "executor",
      agentId,
      kind: "task-resumed",
      event,
      decisions,
      taskRequest: task.request,
    });
  };

  /**
   * Checked when the run would start, like `resume`: the task must still await its pull request
   * for this agent, with no question waiting for the owner (the answer resumes it instead).
   */
  const resumeBlocked = async (
    event: EventOf<"pull-request-blocked">,
    handoff: PullRequestHandoff & { readonly blocker: ExecutorBlocker },
    agentId: AgentId,
  ): Promise<void> => {
    // No run takes the hand-off on: the watch may hand the same observation back, and may finish
    // the task, as if the run had ended.
    const release = () => {
      const now = deps.clock.now();
      return deps.handoffs.markRunEnded(event.organizationId, event.taskId, now, now);
    };
    const task = await deps.tasks.find(event.organizationId, event.taskId);
    if (task?.state !== "awaiting-pull-request" || task.claimedBy !== agentId) {
      await release();
      deps.reportSkip({ kind: "resume-not-needed", event });
      return;
    }
    const asked = (await deps.escalations.list(event.organizationId)).some(
      (escalation) => escalation.taskId === task.id && escalation.state === "open",
    );
    if (asked) {
      await release();
      deps.reportSkip({ kind: "resume-awaits-decisions", event });
      return;
    }
    await execute({
      role: "executor",
      agentId,
      kind: "pull-request-blocked",
      event,
      blocker: handoff.blocker,
      pullRequest: task.pullRequest,
      taskRequest: task.request,
    });
  };

  return async (): Promise<readonly Promise<void>[]> => {
    const runs: Promise<void>[] = [];
    for (;;) {
      const event = await deps.events.takeNextUndispatched(deps.clock.now());
      if (event === undefined) return runs;
      const task = await deps.tasks.find(event.organizationId, event.taskId);
      if (task === undefined) {
        deps.reportSkip({ kind: "task-not-found", event });
        continue;
      }
      if (event.kind === "pull-request-blocked") {
        // Only the executor that claimed the task fixes its pull request (ADR 0008).
        const handoff = await deps.handoffs.find(event.organizationId, event.handoffId);
        // Causes for the owner are never handed to the executor (ADR 0008 decisions 7 and 25).
        if (handoff?.taskId !== task.id || !isExecutorBlocker(handoff.blocker)) {
          deps.reportSkip({ kind: "handoff-not-found", event });
          continue;
        }
        if (task.state !== "awaiting-pull-request") {
          const now = deps.clock.now();
          await deps.handoffs.markRunEnded(event.organizationId, event.taskId, now, now);
          deps.reportSkip({ kind: "resume-not-needed", event });
          continue;
        }
        const agentId = task.claimedBy;
        const { blocker } = handoff;
        runs.push(inTurn(agentId, () => resumeBlocked(event, { ...handoff, blocker }, agentId)));
        continue;
      }
      let trigger: AssignmentEvent;
      if (event.kind === "unclaimed-task-exists") {
        if (task.state !== "unclaimed") {
          deps.reportSkip({ kind: "task-taken", state: task.state, event });
          continue;
        }
        trigger = { kind: event.kind, event };
      } else {
        const escalation = await deps.escalations.find(event.organizationId, event.escalationId);
        if (escalation?.taskId !== task.id) {
          deps.reportSkip({ kind: "escalation-not-found", event });
          continue;
        }
        if (event.kind === "escalation-raised") {
          // The owner may already have answered before the dispatcher took this event.
          const { id, organizationId, taskId, raisedBy, question, raisedAt } = escalation;
          trigger = {
            kind: event.kind,
            event,
            escalation: { state: "open", id, organizationId, taskId, raisedBy, question, raisedAt },
          };
        } else {
          if (escalation.state !== "answered") throw new Error("decision event has no decision");
          trigger = { kind: event.kind, event, escalation };
        }
      }
      for (const role of rolesStartingOn(event.kind)) {
        if (role === "executor" && trigger.kind === "decision-recorded") {
          // Only the executor that asked continues the task; no new executor is started.
          const { event: decided, escalation } = trigger;
          runs.push(inTurn(escalation.raisedBy, () => resume(decided, escalation.raisedBy)));
          continue;
        }
        const assignment: AgentAssignment = {
          role,
          agentId: deps.agentIds.issue(role),
          ...trigger,
          taskRequest: task.request,
        };
        runs.push(inTurn(assignment.agentId, () => execute(assignment)));
      }
    }
  };
};
