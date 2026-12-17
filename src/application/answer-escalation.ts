import type { Clock } from "../domain/clock.js";
import {
  parseDecisionJudgment,
  type InvalidDecisionJudgment,
} from "../domain/decision-judgment.js";
import { parseDecisionReason, type InvalidDecisionReason } from "../domain/decision-reason.js";
import { answerEscalation as answer, type AnsweredEscalation } from "../domain/escalation.js";
import type { EscalationId, OrganizationId } from "../domain/ids.js";
import { decidePushHold, type PushDecision, type PushHold } from "../domain/push-hold.js";
import type { RequestText } from "../domain/request-text.js";
import { err, ok, type Result } from "../domain/result.js";
import type { CodePublication } from "./code-publication.js";
import type { AnswerRejected, EscalationRepository } from "./escalation-repository.js";
import type { EventIdIssuer } from "./event-log.js";
import { describeFailure, pushApprovedHold } from "./publish-task-code.js";
import type { PushHoldRepository } from "./push-hold-repository.js";
import type { TaskRepository } from "./task-repository.js";

export interface AnswerEscalationDeps {
  readonly tasks: TaskRepository;
  readonly escalations: EscalationRepository;
  readonly eventIds: EventIdIssuer;
  readonly clock: Clock;
  readonly pushHolds: PushHoldRepository;
  readonly publication: CodePublication;
}

type Refusal =
  | AnswerRejected
  | InvalidDecisionJudgment
  | InvalidDecisionReason
  /** The escalation holds a push: the answer has to approve or reject it. */
  | { readonly kind: "push-decision-required" }
  /** A push decision for an escalation that holds no push. */
  | { readonly kind: "no-held-push" };

/** What came of the push an answer decided. */
export type HeldPushResult =
  | { readonly kind: "rejected" }
  | { readonly kind: "pushed"; readonly branch: string; readonly commit: string }
  /** The task's commits changed after they were held: nothing was pushed. */
  | { readonly kind: "changed" }
  /** The push failed; the executor's next `aiorg push` of the same commits tries again. */
  | { readonly kind: "failed"; readonly reason: string };

type Answer = AnsweredEscalation & {
  readonly taskRequest: RequestText;
  readonly push?: HeldPushResult;
  /** The hold the answer decided, as it stands after the push (for the owner's screen). */
  readonly pushHold?: PushHold;
};

/**
 * Records the owner's answer. An escalation that holds a push (ADR 0007) needs the owner's
 * approval or rejection with it; on approval the server pushes the held commits at once, only if
 * they are still the task's commits.
 */
export const answerEscalation =
  (deps: AnswerEscalationDeps) =>
  async (input: {
    readonly organizationId: OrganizationId;
    readonly escalationId: EscalationId;
    readonly judgment: string;
    readonly reason: string;
    readonly push?: PushDecision;
  }): Promise<Result<Answer, Refusal>> => {
    const judgment = parseDecisionJudgment(input.judgment);
    if (!judgment.ok) return judgment;
    const reason = parseDecisionReason(input.reason);
    if (!reason.ok) return reason;
    const { organizationId, escalationId } = input;
    const escalation = await deps.escalations.find(organizationId, escalationId);
    if (escalation === undefined) return err({ kind: "not-found" });
    const at = deps.clock.now();
    const result = answer(escalation, { judgment: judgment.value, reason: reason.value }, at);
    if (!result.ok) return result;
    const hold = await deps.pushHolds.find(organizationId, escalationId);
    if (hold === undefined && input.push !== undefined) return err({ kind: "no-held-push" });
    if (hold !== undefined && input.push === undefined)
      return err({ kind: "push-decision-required" });
    const decided =
      hold === undefined || input.push === undefined ? undefined : decidePushHold(hold, input.push);
    if (decided?.ok === false) return err({ kind: "already-answered" });
    const task = await deps.tasks.find(organizationId, escalation.taskId);
    if (task === undefined) throw new Error("escalation has no task");
    const saved = await deps.escalations.recordAnswer(
      result.value,
      {
        id: deps.eventIds.issue(),
        recordedBy: { kind: "owner" },
        kind: "decision-recorded",
        organizationId,
        taskId: task.id,
        escalationId,
        occurredAt: at,
      },
      input.push,
    );
    if (!saved.ok) return saved;
    const answered = { ...saved.value, taskRequest: task.request };
    if (decided === undefined) return ok(answered);
    if (decided.value.state !== "approved")
      return ok({ ...answered, push: { kind: "rejected" }, pushHold: decided.value });
    const pushed = await pushApprovedHold(deps)(decided.value);
    const push: HeldPushResult = pushed.ok
      ? { kind: "pushed", ...pushed.value }
      : pushed.error.kind === "changed-since-approval"
        ? { kind: "changed" }
        : { kind: "failed", reason: describeFailure(pushed.error) };
    const pushHold = (await deps.pushHolds.find(organizationId, escalationId)) ?? decided.value;
    return ok({ ...answered, push, pushHold });
  };
