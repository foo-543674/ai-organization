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

export type Task = UnclaimedTask | ClaimedTask | CompletedTask;

export interface TaskAlreadyClaimed {
  readonly kind: "already-claimed";
  readonly claimedBy: AgentId;
}

export type CompletionRefused =
  | { readonly kind: "not-claimed" }
  | { readonly kind: "claimed-by-another-agent"; readonly claimedBy: AgentId }
  | { readonly kind: "already-completed" };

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
    case "claimed":
      return task.claimedBy === agentId
        ? ok({ ...task, state: "completed", completedAt: at, artifact })
        : err({ kind: "claimed-by-another-agent", claimedBy: task.claimedBy });
  }
};
