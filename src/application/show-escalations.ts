import type { Escalation } from "../domain/escalation.js";
import type { OrganizationId } from "../domain/ids.js";
import type { PushHold } from "../domain/push-hold.js";
import type { RequestText } from "../domain/request-text.js";
import type { EscalationRepository } from "./escalation-repository.js";
import type { PushHoldRepository } from "./push-hold-repository.js";
import type { TaskRepository } from "./task-repository.js";

export interface ShowEscalationsDeps {
  readonly escalations: EscalationRepository;
  readonly tasks: TaskRepository;
  readonly pushHolds: PushHoldRepository;
}

/** An escalation with its task's request, and the push it holds, if it holds one (ADR 0007). */
export type EscalationWithRequest = Escalation & {
  readonly taskRequest: RequestText;
  readonly pushHold?: PushHold;
};

export const showEscalations =
  (deps: ShowEscalationsDeps) =>
  async (input: {
    readonly organizationId: OrganizationId;
  }): Promise<readonly EscalationWithRequest[]> => {
    const escalations = await deps.escalations.list(input.organizationId);
    if (escalations.length === 0) return [];
    const tasks = await deps.tasks.list(input.organizationId);
    const requests = new Map(tasks.map((task) => [task.id, task.request]));
    const holds = new Map(
      (await deps.pushHolds.list(input.organizationId)).map((hold) => [hold.escalationId, hold]),
    );
    return escalations
      .map((escalation) => {
        const taskRequest = requests.get(escalation.taskId);
        if (taskRequest === undefined) throw new Error("escalation has no task");
        const pushHold = holds.get(escalation.id);
        return { ...escalation, taskRequest, ...(pushHold === undefined ? {} : { pushHold }) };
      })
      .sort((a, b) => {
        if (a.state !== b.state) return a.state === "open" ? -1 : 1;
        return a.raisedAt.getTime() - b.raisedAt.getTime();
      });
  };
