import type { Clock } from "../domain/clock.js";
import type { OrganizationEvent } from "../domain/organization-event.js";
import { rolesStartingOn } from "../domain/role.js";
import type {
  AgentAssignment,
  AgentIdIssuer,
  AgentLauncher,
  AgentRunOutcome,
  AssignmentEvent,
} from "./agent-launcher.js";
import type { EscalationRepository } from "./escalation-repository.js";
import type { EventLog } from "./event-log.js";
import type { TaskRepository } from "./task-repository.js";

/** Why an event was taken but no agent was started for it. */
export type EventSkipped =
  | { readonly kind: "escalation-not-found"; readonly event: OrganizationEvent }
  | { readonly kind: "task-not-found"; readonly event: OrganizationEvent }
  | {
      readonly kind: "task-taken";
      readonly state: "claimed" | "completed";
      readonly event: OrganizationEvent;
    };

export interface DispatchEventsDeps {
  readonly escalations: EscalationRepository;
  readonly events: EventLog;
  readonly tasks: TaskRepository;
  readonly agents: AgentLauncher;
  readonly agentIds: AgentIdIssuer;
  readonly clock: Clock;
  /** Receives how every started agent run ended (including failures to start). */
  readonly reportRun: (assignment: AgentAssignment, outcome: AgentRunOutcome) => void;
  readonly reportSkip: (skipped: EventSkipped) => void;
  /** Receives unexpected errors (bugs, broken storage). Agent runs never reject. */
  readonly reportError: (error: unknown) => void;
}

/**
 * Hands every undispatched event to the roles that start on it, starting one agent per role.
 * Deterministic (no LLM). Returns the started runs without waiting for them, so a long agent run
 * does not hold back later events; each returned promise settles after its outcome is reported.
 *
 * NOTE: provisional — dispatch is at most once. An event whose agent fails is not handed out
 * again; redelivery (and how many times) is undecided and belongs to a later slice.
 */
export const dispatchEvents =
  (deps: DispatchEventsDeps) => async (): Promise<readonly Promise<void>[]> => {
    const runs: Promise<void>[] = [];
    for (;;) {
      const event = await deps.events.takeNextUndispatched(deps.clock.now());
      if (event === undefined) return runs;
      const task = await deps.tasks.find(event.organizationId, event.taskId);
      if (task === undefined) {
        deps.reportSkip({ kind: "task-not-found", event });
        continue;
      }
      let trigger: AssignmentEvent;
      if (event.kind === "unclaimed-task-exists") {
        if (task.state !== "unclaimed") {
          deps.reportSkip({ kind: "task-taken", state: task.state, event });
          continue;
        }
        trigger = { kind: event.kind, event };
      } else {
        const escalation = await deps.escalations.find(event.organizationId, event.escalationId);
        if (escalation?.taskId !== task.id) {
          deps.reportSkip({ kind: "escalation-not-found", event });
          continue;
        }
        if (event.kind === "escalation-raised") {
          // The owner may already have answered before the dispatcher took this event.
          const { id, organizationId, taskId, raisedBy, question, raisedAt } = escalation;
          trigger = {
            kind: event.kind,
            event,
            escalation: { state: "open", id, organizationId, taskId, raisedBy, question, raisedAt },
          };
        } else {
          if (escalation.state !== "answered") throw new Error("decision event has no decision");
          trigger = { kind: event.kind, event, escalation };
        }
      }
      for (const role of rolesStartingOn(event.kind)) {
        const assignment: AgentAssignment = {
          role,
          agentId: deps.agentIds.issue(role),
          ...trigger,
          taskRequest: task.request,
        };
        runs.push(
          deps.agents.launch(assignment).then(
            (outcome) => {
              deps.reportRun(assignment, outcome);
            },
            (error: unknown) => {
              deps.reportError(error);
            },
          ),
        );
      }
    }
  };
