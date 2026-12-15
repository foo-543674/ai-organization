import type { Clock } from "../domain/clock.js";
import type { OrganizationId, TaskId } from "../domain/ids.js";
import { parseRequestText, type InvalidRequestText } from "../domain/request-text.js";
import { ok, type Result } from "../domain/result.js";
import { openTask } from "../domain/task.js";
import type { EventIdIssuer } from "./event-log.js";
import type { TaskIdIssuer, TaskRepository } from "./task-repository.js";

export interface AcceptRequestDeps {
  readonly tasks: TaskRepository;
  readonly ids: TaskIdIssuer;
  readonly eventIds: EventIdIssuer;
  readonly clock: Clock;
}

/**
 * Turns a request from the owner into an unclaimed task of the organization, and announces it
 * with an `unclaimed-task-exists` event so the roles that take on tasks start.
 */
export const acceptRequest =
  (deps: AcceptRequestDeps) =>
  async (input: {
    readonly organizationId: OrganizationId;
    readonly text: string;
  }): Promise<Result<{ readonly taskId: TaskId }, InvalidRequestText>> => {
    const request = parseRequestText(input.text);
    if (!request.ok) return request;
    const now = deps.clock.now();
    const task = openTask({
      id: deps.ids.issue(),
      organizationId: input.organizationId,
      request: request.value,
      createdAt: now,
    });
    await deps.tasks.open(task, {
      id: deps.eventIds.issue(),
      recordedBy: { kind: "owner" },
      organizationId: input.organizationId,
      occurredAt: now,
      kind: "unclaimed-task-exists",
      taskId: task.id,
    });
    return ok({ taskId: task.id });
  };
