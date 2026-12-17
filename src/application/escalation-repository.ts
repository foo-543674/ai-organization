import type {
  AlreadyAnswered,
  AnsweredEscalation,
  Escalation,
  EscalationRefused,
  OpenEscalation,
} from "../domain/escalation.js";
import type { EscalationId, OrganizationId } from "../domain/ids.js";
import type { NewEventOf } from "../domain/organization-event.js";
import type { AwaitingPushHold, PushDecision } from "../domain/push-hold.js";
import type { Result } from "../domain/result.js";

export interface EscalationIdIssuer {
  issue(): EscalationId;
}

interface NotFound {
  readonly kind: "not-found";
}

export type RaiseRejected = EscalationRefused | NotFound;
export type AnswerRejected = AlreadyAnswered | NotFound;

/** Each conditional write and its announcement succeed or fail together. */
export interface EscalationRepository {
  /** With `pushHold`, the escalation asks to approve that push and is stored with it. */
  raise(
    escalation: OpenEscalation,
    announcement: NewEventOf<"escalation-raised">,
    pushHold?: AwaitingPushHold,
  ): Promise<Result<OpenEscalation, RaiseRejected>>;
  find(organizationId: OrganizationId, id: EscalationId): Promise<Escalation | undefined>;
  /**
   * An escalation that holds a push is answered with `pushDecision` (and only such a one): the
   * hold is decided with the answer. A call that breaks this is a bug and throws.
   */
  recordAnswer(
    answered: AnsweredEscalation,
    announcement: NewEventOf<"decision-recorded">,
    pushDecision?: PushDecision,
  ): Promise<Result<AnsweredEscalation, AnswerRejected>>;
  list(organizationId: OrganizationId): Promise<readonly Escalation[]>;
}
