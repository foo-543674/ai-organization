import type { AgentOutputTail } from "./agent-output-tail.js";
import { ARTIFACT_TEXT_MAX_LENGTH, type ArtifactText } from "./artifact-text.js";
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

/** The pull request the server opened (or found open) for a task's branch (ADR 0007). */
export interface PullRequestRef {
  readonly number: number;
  readonly url: string;
}

/**
 * How a task's pull request ended: merged, closed without merging (ADR 0008), or closed by the
 * server because it changed nothing against its base any more: its change was in the base already
 * (ADR 0008 decision 27).
 */
export type PullRequestOutcome = "merged" | "closed" | "already-in-base";

/**
 * A task the agent that claimed it has finished, with the artifact it reported. A task whose code
 * went out in a pull request finishes when that pull request is merged or closed (ADR 0008).
 */
export interface CompletedTask extends TaskFacts {
  readonly state: "completed";
  readonly claimedBy: AgentId;
  readonly claimedAt: Date;
  readonly completedAt: Date;
  readonly artifact: ArtifactText;
  readonly pullRequest?: PullRequestRef & { readonly outcome: PullRequestOutcome };
}

/**
 * A task whose agent reported while the task's pull request is still open: the task waits for
 * the pull request's outcome, and the same agent goes on fixing it when it is blocked (ADR 0008).
 */
export interface AwaitingPullRequestTask extends TaskFacts {
  readonly state: "awaiting-pull-request";
  readonly claimedBy: AgentId;
  readonly claimedAt: Date;
  readonly reportedAt: Date;
  /** The latest artifact the agent reported. */
  readonly artifact: ArtifactText;
  readonly pullRequest: PullRequestRef;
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

export type Task =
  UnclaimedTask | ClaimedTask | AwaitingPullRequestTask | CompletedTask | AbandonedTask;

/** A task its agent is still working on: claimed, or awaiting the outcome of its pull request. */
export type HeldTask = ClaimedTask | AwaitingPullRequestTask;

export interface TaskAlreadyClaimed {
  readonly kind: "already-claimed";
  readonly claimedBy: AgentId;
}

export type CompletionRefused =
  | { readonly kind: "not-claimed" }
  | { readonly kind: "claimed-by-another-agent"; readonly claimedBy: AgentId }
  | { readonly kind: "already-completed" }
  | { readonly kind: "abandoned" };

export type AbandonmentRefused =
  | CompletionRefused
  /** The pull request is the task's result; the server's watch goes on with it (ADR 0008). */
  | { readonly kind: "awaiting-pull-request" };

export interface SettlementRefused {
  readonly kind: "not-awaiting-pull-request";
  readonly state: Exclude<Task["state"], "awaiting-pull-request">;
}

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
 * The task, if the agent is still working on it: claimed by that agent, or awaiting the outcome of
 * its pull request, and neither completed nor abandoned. Only then may the agent act on the task's
 * work (publish its code changes).
 */
export const heldBy = (task: Task, agentId: AgentId): Result<HeldTask, CompletionRefused> => {
  switch (task.state) {
    case "unclaimed":
      return err({ kind: "not-claimed" });
    case "completed":
      return err({ kind: "already-completed" });
    case "abandoned":
      return err({ kind: "abandoned" });
    case "claimed":
    case "awaiting-pull-request":
      return task.claimedBy === agentId
        ? ok(task)
        : err({ kind: "claimed-by-another-agent", claimedBy: task.claimedBy });
  }
};

/**
 * Records the artifact an agent reports for the task it holds. Without a pull request the task is
 * completed, once. With the task's open pull request it waits for that pull request's outcome
 * instead (ADR 0008), and the agent may report again while it waits (the new artifact replaces
 * the old one).
 */
export const reportTask = (
  task: Task,
  agentId: AgentId,
  artifact: ArtifactText,
  at: Date,
  pullRequest: PullRequestRef | undefined,
): Result<CompletedTask | AwaitingPullRequestTask, CompletionRefused> => {
  const held = heldBy(task, agentId);
  if (!held.ok) return held;
  const { value } = held;
  const facts = {
    id: value.id,
    organizationId: value.organizationId,
    request: value.request,
    createdAt: value.createdAt,
    claimedBy: value.claimedBy,
    claimedAt: value.claimedAt,
    artifact,
  };
  if (value.state === "awaiting-pull-request")
    return ok({
      ...facts,
      state: "awaiting-pull-request",
      reportedAt: at,
      pullRequest: value.pullRequest,
    });
  return pullRequest === undefined
    ? ok({ ...facts, state: "completed", completedAt: at })
    : ok({ ...facts, state: "awaiting-pull-request", reportedAt: at, pullRequest });
};

/**
 * The artifact with the server's note under it (ADR 0008 decision 27), within the artifact's
 * length: the end of the agent's text gives way to the note, never the note.
 */
export const withServerNote = (artifact: ArtifactText, note: string): ArtifactText => {
  const suffix = `\n\n---\n${note.slice(0, ARTIFACT_TEXT_MAX_LENGTH / 2)}`;
  return `${artifact.slice(0, ARTIFACT_TEXT_MAX_LENGTH - suffix.length)}${suffix}` as ArtifactText;
};

/**
 * Finishes a task awaiting its pull request once the pull request was merged or closed. The last
 * reported artifact stays the task's artifact (ADR 0008), with the server's note under it when
 * there is one (why the server closed the pull request).
 */
export const settlePullRequest = (
  task: Task,
  outcome: PullRequestOutcome,
  at: Date,
  note?: string,
): Result<CompletedTask, SettlementRefused> => {
  if (task.state !== "awaiting-pull-request")
    return err({ kind: "not-awaiting-pull-request", state: task.state });
  return ok({
    id: task.id,
    organizationId: task.organizationId,
    request: task.request,
    createdAt: task.createdAt,
    claimedBy: task.claimedBy,
    claimedAt: task.claimedAt,
    artifact: note === undefined ? task.artifact : withServerNote(task.artifact, note),
    state: "completed",
    completedAt: at,
    pullRequest: { ...task.pullRequest, outcome },
  });
};

export interface AdoptionRefused {
  readonly kind: "not-completed-without-pull-request";
}

/**
 * Puts a task that completed before its pull request was recorded (before ADR 0008) back on that
 * pull request, still open: the task awaits its outcome again, held by the agent that claimed
 * it, with its reported artifact as the latest report. Only a completed task without a pull
 * request outcome can be adopted; any other state is left as it is.
 */
export const adoptPullRequest = (
  task: Task,
  pullRequest: PullRequestRef,
): Result<AwaitingPullRequestTask, AdoptionRefused> => {
  if (task.state !== "completed" || task.pullRequest !== undefined)
    return err({ kind: "not-completed-without-pull-request" });
  return ok({
    id: task.id,
    organizationId: task.organizationId,
    request: task.request,
    createdAt: task.createdAt,
    claimedBy: task.claimedBy,
    claimedAt: task.claimedAt,
    artifact: task.artifact,
    state: "awaiting-pull-request",
    reportedAt: task.completedAt,
    pullRequest,
  });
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
    case "awaiting-pull-request":
      return err({ kind: "awaiting-pull-request" });
    case "claimed":
      return task.claimedBy === agentId
        ? ok({ ...task, ...ending, state: "abandoned", abandonedAt: at })
        : err({ kind: "claimed-by-another-agent", claimedBy: task.claimedBy });
  }
};
