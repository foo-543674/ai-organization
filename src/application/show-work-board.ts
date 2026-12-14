import type { OrganizationId } from "../domain/ids.js";
import type { Task } from "../domain/task.js";
import type { TaskRepository } from "./task-repository.js";

export interface ShowWorkBoardDeps {
  readonly tasks: TaskRepository;
}

/** Answers who is working on what in the organization, newest task first. */
export const showWorkBoard =
  (deps: ShowWorkBoardDeps) =>
  async (input: { readonly organizationId: OrganizationId }): Promise<readonly Task[]> => {
    const tasks = await deps.tasks.list(input.organizationId);
    return [...tasks].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
  };
