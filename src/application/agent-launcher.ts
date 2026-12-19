import type { AnsweredEscalation, OpenEscalation } from "../domain/escalation.js";
import type { AgentId } from "../domain/ids.js";
import type { EventOf } from "../domain/organization-event.js";
import type { ExecutorBlocker } from "../domain/pull-request-watch.js";
import type { RequestText } from "../domain/request-text.js";
import type { PullRequestRef } from "../domain/task.js";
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
    }
  | {
      /**
       * The agent that claimed a task continues it once the owner has answered every question
       * it asked. `decisions` holds all of them, oldest first; the event is the last answer.
       */
      readonly kind: "task-resumed";
      readonly event: EventOf<"decision-recorded">;
      readonly decisions: readonly AnsweredEscalation[];
    }
  | {
      /**
       * The agent that claimed a task continues it to fix the task's pull request, blocked by
       * `blocker` (ADR 0008). The details of failed checks are read with `aiorg checks`; the
       * listed authors' comments come quoted in the blocker.
       */
      readonly kind: "pull-request-blocked";
      readonly event: EventOf<"pull-request-blocked">;
      readonly blocker: ExecutorBlocker;
      readonly pullRequest: PullRequestRef;
    };

export type AgentAssignment = AssignmentEvent & {
  readonly role: RoleId;
  readonly agentId: AgentId;
  readonly taskRequest: RequestText;
};

/**
 * How an agent run ended. A refused run is a predictable failure, not a crash of the app.
 * `output` is the end of what the agent printed, with passed-through secrets already replaced.
 */
export type AgentRunOutcome =
  | { readonly kind: "finished"; readonly output: string }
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
