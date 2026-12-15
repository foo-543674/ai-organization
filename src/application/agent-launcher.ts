import type { AnsweredEscalation, OpenEscalation } from "../domain/escalation.js";
import type { AgentId } from "../domain/ids.js";
import type { EventOf } from "../domain/organization-event.js";
import type { RequestText } from "../domain/request-text.js";
import type { RoleId } from "../domain/role.js";

/** What an agent needs to know to start acting in a role on an event. */
export type AssignmentEvent =
  | { readonly kind: "unclaimed-task-exists"; readonly event: EventOf<"unclaimed-task-exists"> }
  | {
      readonly kind: "escalation-raised";
      readonly event: EventOf<"escalation-raised">;
      readonly escalation: OpenEscalation;
    }
  | {
      readonly kind: "decision-recorded";
      readonly event: EventOf<"decision-recorded">;
      readonly escalation: AnsweredEscalation;
    };

export type AgentAssignment = AssignmentEvent & {
  readonly role: RoleId;
  readonly agentId: AgentId;
  readonly taskRequest: RequestText;
};

/** How an agent run ended. A refused run is a predictable failure, not a crash of the app. */
export type AgentRunOutcome =
  | { readonly kind: "finished" }
  | { readonly kind: "not-configured" }
  | { readonly kind: "failed-to-start"; readonly reason: string }
  | {
      readonly kind: "exited-with-failure";
      readonly exitCode: number | null;
      readonly output: string;
    }
  | { readonly kind: "timed-out"; readonly output: string };

/** Starts an agent for a role and waits until it ends. Implemented by agent adapters. */
export interface AgentLauncher {
  launch(assignment: AgentAssignment): Promise<AgentRunOutcome>;
}

/** Issues an identifier for each agent run, so the work board can tell runs apart. */
export interface AgentIdIssuer {
  issue(role: RoleId): AgentId;
}
