import {
  authorizeAgentOperation,
  type AgentIdentity,
  type NotPermitted,
} from "../domain/agent-identity.js";
import type { Clock } from "../domain/clock.js";
import {
  placeContextAddition,
  type ContextAddition,
  type DecisionNotRecorded,
} from "../domain/context-addition.js";
import { parseContextLayerId, type InvalidContextLayer } from "../domain/context-layer.js";
import { parseContextText, type InvalidContextText } from "../domain/context-text.js";
import type { EscalationId, OrganizationId } from "../domain/ids.js";
import { err, ok, type Result } from "../domain/result.js";
import type {
  ContextAdditionIdIssuer,
  ContextAdditionRepository,
} from "./context-addition-repository.js";
import type { ContextStore } from "./context-store.js";
import type { EscalationRepository } from "./escalation-repository.js";
import type { TaskRepository } from "./task-repository.js";

export interface AddContextDeps {
  readonly tasks: TaskRepository;
  readonly escalations: EscalationRepository;
  readonly additions: ContextAdditionRepository;
  readonly additionIds: ContextAdditionIdIssuer;
  readonly contextStore: ContextStore;
  readonly clock: Clock;
}

type Refusal =
  InvalidContextLayer | InvalidContextText | DecisionNotRecorded | { readonly kind: "not-found" };

export const addContext =
  (deps: AddContextDeps) =>
  async (input: {
    readonly organizationId: OrganizationId;
    readonly escalationId: EscalationId;
    readonly identity: AgentIdentity;
    readonly layer: string;
    readonly text: string;
  }): Promise<Result<ContextAddition, Refusal | NotPermitted>> => {
    const permission = authorizeAgentOperation(input.identity, {
      kind: "add-context",
      escalationId: input.escalationId,
    });
    if (!permission.ok) return permission;
    const layer = parseContextLayerId(input.layer);
    if (!layer.ok) return layer;
    const text = parseContextText(input.text);
    if (!text.ok) return text;
    const { organizationId, escalationId } = input;
    const escalation = await deps.escalations.find(organizationId, escalationId);
    if (escalation === undefined) return err({ kind: "not-found" });
    const result = placeContextAddition(escalation, {
      id: deps.additionIds.issue(),
      addedAt: deps.clock.now(),
      addedBy: input.identity.agentId,
      layer: layer.value,
      text: text.value,
    });
    if (!result.ok) return result;
    const plan = result.value;
    const task = await deps.tasks.find(organizationId, escalation.taskId);
    if (task === undefined) throw new Error("escalation has no task");
    if (escalation.state !== "answered") throw new Error("addition has no decision");
    let addition: ContextAddition;
    if (plan.owner === "task") {
      addition = plan;
    } else if (plan.owner === "owner") {
      const written = await deps.contextStore.append({
        owner: plan.owner,
        layer: plan.layer,
        addedAt: plan.addedAt,
        text: plan.text,
      });
      addition = { ...plan, ...written };
    } else {
      const { decidedAt, judgment, reason } = escalation.decision;
      const { location } = await deps.contextStore.append({
        owner: plan.owner,
        layer: plan.layer,
        heading: `Decision ${escalationId} (${decidedAt.toISOString()})`,
        text: plan.text,
        request: task.request,
        question: escalation.question,
        judgment,
        reason,
      });
      addition = { ...plan, location };
    }
    // NOTE: The provisional file append and DB insert are not atomic. A crash between
    // them leaves a document entry without a corresponding record.
    await deps.additions.record(addition);
    return ok(addition);
  };
