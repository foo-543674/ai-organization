import type {
  AlreadyAnswered,
  AnsweredEscalation,
  Escalation,
  EscalationRefused,
  OpenEscalation,
} from "../domain/escalation.js";
import type { EscalationId, OrganizationId } from "../domain/ids.js";
import type { NewEventOf } from "../domain/organization-event.js";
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
  raise(
    escalation: OpenEscalation,
    announcement: NewEventOf<"escalation-raised">,
  ): Promise<Result<OpenEscalation, RaiseRejected>>;
  find(organizationId: OrganizationId, id: EscalationId): Promise<Escalation | undefined>;
  recordAnswer(
    answered: AnsweredEscalation,
    announcement: NewEventOf<"decision-recorded">,
  ): Promise<Result<AnsweredEscalation, AnswerRejected>>;
  list(organizationId: OrganizationId): Promise<readonly Escalation[]>;
}
