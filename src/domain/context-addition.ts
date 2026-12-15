import { LAYER_OWNERS, WRITE_GATES, type ContextLayerId } from "./context-layer.js";
import type { ContextText } from "./context-text.js";
import type { Escalation } from "./escalation.js";
import type { AgentId, ContextAdditionId, EscalationId, OrganizationId, TaskId } from "./ids.js";
import { err, ok, type Result } from "./result.js";

interface AdditionFacts {
  readonly id: ContextAdditionId;
  readonly text: ContextText;
  readonly addedBy: AgentId;
  readonly addedAt: Date;
}

interface Source extends AdditionFacts {
  readonly organizationId: OrganizationId;
  readonly escalationId: EscalationId;
  readonly taskId: TaskId;
}

const placements = {
  none: "applied",
  "owner-reviews-diff-before-push": "awaiting-owner-review",
} as const;

export const destinationFor = (layer: ContextLayerId) => {
  switch (layer) {
    case "one-off":
      return { layer, owner: LAYER_OWNERS[layer], placement: "kept-with-task" } as const;
    case "purpose-context": {
      const owner = LAYER_OWNERS[layer];
      return { layer, owner, placement: placements[WRITE_GATES[owner]] } as const;
    }
    case "universal-way-of-thinking":
    case "situational-way-of-thinking": {
      const owner = LAYER_OWNERS[layer];
      return { layer, owner, placement: placements[WRITE_GATES[owner]] } as const;
    }
  }
};

export type PlannedAddition = Source & ReturnType<typeof destinationFor>;
export type ContextAddition =
  | Extract<PlannedAddition, { placement: "kept-with-task" }>
  | (Extract<PlannedAddition, { placement: "applied" }> & { readonly location: string })
  | (Extract<PlannedAddition, { placement: "awaiting-owner-review" }> & {
      readonly location: string;
      readonly appended: string;
    });

export interface DecisionNotRecorded {
  readonly kind: "decision-not-recorded";
}

export const placeContextAddition = (
  escalation: Escalation,
  facts: AdditionFacts & { readonly layer: ContextLayerId },
): Result<PlannedAddition, DecisionNotRecorded> => {
  if (escalation.state === "open") return err({ kind: "decision-not-recorded" });
  const source = {
    ...facts,
    organizationId: escalation.organizationId,
    escalationId: escalation.id,
    taskId: escalation.taskId,
  };
  return ok({ ...source, ...destinationFor(facts.layer) });
};
