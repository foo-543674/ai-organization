import type { OrganizationId } from "../domain/ids.js";
import type { Task } from "../domain/task.js";
import type {
  PullRequestHandoff,
  PullRequestHandoffRepository,
} from "./pull-request-handoff-repository.js";
import type { TaskRepository } from "./task-repository.js";

export interface ShowWorkBoardDeps {
  readonly tasks: TaskRepository;
  readonly handoffs: PullRequestHandoffRepository;
}

/** A task on the board, with what last blocked its pull request while it awaits it (ADR 0008). */
export interface WorkBoardEntry {
  readonly task: Task;
  readonly lastHandoff?: PullRequestHandoff;
}

/** Answers who is working on what in the organization, newest task first. */
export const showWorkBoard =
  (deps: ShowWorkBoardDeps) =>
  async (input: {
    readonly organizationId: OrganizationId;
  }): Promise<readonly WorkBoardEntry[]> => {
    const tasks = await deps.tasks.list(input.organizationId);
    const sorted = [...tasks].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    return Promise.all(
      sorted.map(async (task): Promise<WorkBoardEntry> => {
        if (task.state !== "awaiting-pull-request") return { task };
        const lastHandoff = await deps.handoffs.latestOf(input.organizationId, task.id);
        return lastHandoff === undefined ? { task } : { task, lastHandoff };
      }),
    );
  };
