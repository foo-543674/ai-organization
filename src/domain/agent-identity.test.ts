import { it, expect } from "vitest";
import { ROLE_IDS } from "./role.js";
import type { AgentId, TaskId, EscalationId } from "./ids.js";
import type { EventId } from "./organization-event.js";
import { authorizeAgentOperation } from "./agent-identity.js";
const facts = { eventId: "e" as EventId, taskId: "t" as TaskId, escalationId: "q" as EscalationId };
for (const role of ROLE_IDS) {
  for (const trigger of [
    "unclaimed-task-exists",
    "escalation-raised",
    "decision-recorded",
  ] as const) {
    for (const same of [true, false]) {
      it.each(["claim", "report", "escalate", "publish", "add-context"] as const)(
        role + " on " + trigger + (same ? " same" : " other") + " target %s",
        (kind) => {
          const identity = { agentId: "a" as AgentId, role, trigger: { ...facts, kind: trigger } };
          const operation =
            kind === "add-context"
              ? { kind, escalationId: same ? facts.escalationId : ("other" as EscalationId) }
              : { kind, taskId: same ? facts.taskId : ("other" as TaskId) };
          const allowed =
            same &&
            (kind === "add-context"
              ? role === "context-curator" && trigger === "decision-recorded"
              : role === "executor" &&
                (trigger === "unclaimed-task-exists" ||
                  (trigger === "decision-recorded" && kind !== "claim")));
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
