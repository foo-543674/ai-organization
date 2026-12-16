import type { AgentOutputTail } from "./agent-output-tail.js";
import type { ArtifactText } from "./artifact-text.js";
import type { AgentId, OrganizationId, TaskId } from "./ids.js";
import type { RequestText } from "./request-text.js";
import { err, ok, type Result } from "./result.js";

interface TaskFacts {
  readonly id: TaskId;
  readonly organizationId: OrganizationId;
  readonly request: RequestText;
  readonly createdAt: Date;
}

/** A task nobody has taken on yet. */
export interface UnclaimedTask extends TaskFacts {
  readonly state: "unclaimed";
}

/** A task exactly one agent has taken on and is working on. */
export interface ClaimedTask extends TaskFacts {
  readonly state: "claimed";
  readonly claimedBy: AgentId;
  readonly claimedAt: Date;
}

/** A task the agent that claimed it has finished, with the artifact it reported. */
export interface CompletedTask extends TaskFacts {
  readonly state: "completed";
  readonly claimedBy: AgentId;
  readonly claimedAt: Date;
  readonly completedAt: Date;
  readonly artifact: ArtifactText;
}

/**
 * How the run of the agent that claimed a task ended, when it left neither a result nor a
 * question for the owner: it exited normally, exited with a failure, ran out of time, or never
 * started.
 */
export type RunEnding = "ended-without-result" | "failed" | "timed-out" | "not-started";

/**
 * A task whose agent's run ended without reporting a result or asking the owner for a decision.
 * Nobody continues it; the owner sees why it stopped and can ask again.
 */
export interface AbandonedTask extends TaskFacts {
  readonly state: "abandoned";
  readonly claimedBy: AgentId;
  readonly claimedAt: Date;
  readonly abandonedAt: Date;
  readonly runEnding: RunEnding;
  /** The end of the agent's output (for "not-started", the launcher's reason). May be empty. */
  readonly outputTail: AgentOutputTail;
}

export type Task = UnclaimedTask | ClaimedTask | CompletedTask | AbandonedTask;

export interface TaskAlreadyClaimed {
  readonly kind: "already-claimed";
  readonly claimedBy: AgentId;
}

export type CompletionRefused =
  | { readonly kind: "not-claimed" }
  | { readonly kind: "claimed-by-another-agent"; readonly claimedBy: AgentId }
  | { readonly kind: "already-completed" }
  | { readonly kind: "abandoned" };

export type AbandonmentRefused = CompletionRefused;

export const openTask = (facts: TaskFacts): UnclaimedTask => ({ ...facts, state: "unclaimed" });

/** Records that an agent takes on a task. A task can be claimed by at most one agent. */
export const claimTask = (
  task: Task,
  agentId: AgentId,
  at: Date,
): Result<ClaimedTask, TaskAlreadyClaimed> =>
  task.state === "unclaimed"
    ? ok({ ...task, state: "claimed", claimedBy: agentId, claimedAt: at })
    : err({ kind: "already-claimed", claimedBy: task.claimedBy });

/**
 * The task, if the agent is still working on it: claimed by that agent and neither completed nor
 * abandoned. Only then may the agent act on the task's work (publish its code changes).
 */
export const heldBy = (task: Task, agentId: AgentId): Result<ClaimedTask, CompletionRefused> => {
  switch (task.state) {
    case "unclaimed":
      return err({ kind: "not-claimed" });
    case "completed":
      return err({ kind: "already-completed" });
    case "abandoned":
      return err({ kind: "abandoned" });
    case "claimed":
      return task.claimedBy === agentId
        ? ok(task)
        : err({ kind: "claimed-by-another-agent", claimedBy: task.claimedBy });
  }
};

/** Records the artifact of a task. Only the agent that claimed the task can complete it, once. */
export const completeTask = (
  task: Task,
  agentId: AgentId,
  artifact: ArtifactText,
  at: Date,
): Result<CompletedTask, CompletionRefused> => {
  switch (task.state) {
    case "unclaimed":
      return err({ kind: "not-claimed" });
    case "completed":
      return err({ kind: "already-completed" });
    case "abandoned":
      return err({ kind: "abandoned" });
    case "claimed":
      return task.claimedBy === agentId
        ? ok({ ...task, state: "completed", completedAt: at, artifact })
        : err({ kind: "claimed-by-another-agent", claimedBy: task.claimedBy });
  }
};

/**
 * Records that the run of the agent working on a task ended without a result. Only a task still
 * claimed by that agent can be abandoned; whether the run asked the owner for a decision (and so
 * is waiting, not abandoned) is for the caller to rule out first.
 */
export const abandonTask = (
  task: Task,
  agentId: AgentId,
  ending: { readonly runEnding: RunEnding; readonly outputTail: AgentOutputTail },
  at: Date,
): Result<AbandonedTask, AbandonmentRefused> => {
  switch (task.state) {
    case "unclaimed":
      return err({ kind: "not-claimed" });
    case "completed":
      return err({ kind: "already-completed" });
    case "abandoned":
      return err({ kind: "abandoned" });
    case "claimed":
      return task.claimedBy === agentId
        ? ok({ ...task, ...ending, state: "abandoned", abandonedAt: at })
        : err({ kind: "claimed-by-another-agent", claimedBy: task.claimedBy });
  }
};
