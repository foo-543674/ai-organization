import { it, expect } from "vitest";
import { ROLE_IDS } from "./role.js";
import type { AgentId, TaskId, EscalationId, PullRequestHandoffId } from "./ids.js";
import type { EventId } from "./organization-event.js";
import { authorizeAgentOperation, type AgentIdentity } from "./agent-identity.js";
const facts = { eventId: "e" as EventId, taskId: "t" as TaskId };
const escalationId = "q" as EscalationId;
const triggerOf = (
  kind:
    "unclaimed-task-exists" | "escalation-raised" | "decision-recorded" | "pull-request-blocked",
): AgentIdentity["trigger"] =>
  kind === "unclaimed-task-exists"
    ? { ...facts, kind }
    : kind === "pull-request-blocked"
      ? { ...facts, kind, handoffId: "h" as PullRequestHandoffId }
      : { ...facts, kind, escalationId };
for (const role of ROLE_IDS) {
  for (const trigger of [
    "unclaimed-task-exists",
    "escalation-raised",
    "decision-recorded",
    "pull-request-blocked",
  ] as const) {
    for (const same of [true, false]) {
      it.each(["claim", "report", "escalate", "publish", "add-context"] as const)(
        role + " on " + trigger + (same ? " same" : " other") + " target %s",
        (kind) => {
          const identity = { agentId: "a" as AgentId, role, trigger: triggerOf(trigger) };
          const operation =
            kind === "add-context"
              ? { kind, escalationId: same ? escalationId : ("other" as EscalationId) }
              : { kind, taskId: same ? facts.taskId : ("other" as TaskId) };
          // The executor resumed on its blocked pull request goes on like one resumed on a
          // decision: everything on its task but claiming it again (ADR 0008).
          const allowed =
            same &&
            (kind === "add-context"
              ? role === "context-curator" && trigger === "decision-recorded"
              : role === "executor" &&
                (trigger === "unclaimed-task-exists" ||
                  ((trigger === "decision-recorded" || trigger === "pull-request-blocked") &&
                    kind !== "claim")));
          expect(authorizeAgentOperation(identity, operation)).toEqual(
            allowed
              ? { ok: true, value: undefined }
              : { ok: false, error: { kind: "not-permitted" } },
          );
        },
      );
    }
  }
}
