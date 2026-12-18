import type { Clock } from "../domain/clock.js";
import type { OrganizationId } from "../domain/ids.js";
import {
  adoptPullRequest,
  type AwaitingPullRequestTask,
  type CompletedTask,
} from "../domain/task.js";
import type { PullRequestReading } from "./pull-request-reading.js";
import type { TaskRepository } from "./task-repository.js";

export interface AdoptOpenPullRequestsDeps {
  readonly organizationId: OrganizationId;
  readonly tasks: TaskRepository;
  readonly pullRequests: PullRequestReading;
  readonly clock: Clock;
  readonly reportAdopted: (task: AwaitingPullRequestTask) => void;
  /** A task GitHub could not be asked about this time; the next start asks again. */
  readonly reportUnread: (task: CompletedTask, reason: string) => void;
}

/**
 * Puts the tasks that completed before their pull request was recorded (before ADR 0008) back on
 * the pull request still open from their branch, so the executor that claimed them goes on
 * owning it: the server's watch then hands its blockers back to that same agent. Deterministic
 * (no LLM), and the same on every run: each completed task is looked up once (a completed task
 * can no longer open a pull request), and one that is adopted is no longer completed.
 */
export const adoptOpenPullRequests =
  (deps: AdoptOpenPullRequestsDeps) => async (): Promise<void> => {
    for (const task of await deps.tasks.listAdoptionCandidates(deps.organizationId)) {
      const found = await deps.pullRequests.findOpen(task.id);
      if (!found.ok) {
        deps.reportUnread(task, found.error);
        continue;
      }
      const adopted = found.value === undefined ? undefined : adoptPullRequest(task, found.value);
      if (adopted !== undefined && !adopted.ok) continue;
      const recorded = await deps.tasks.recordAdoptionCheck(task, deps.clock.now(), adopted?.value);
      if (recorded.ok && adopted !== undefined) deps.reportAdopted(adopted.value);
    }
  };
