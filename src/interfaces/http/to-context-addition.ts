import type { ContextAddition } from "../../contract/context-additions.js";
import type { ContextAddition as Addition } from "../../domain/context-addition.js";

export const toContextAddition = (item: Addition): ContextAddition => {
  const facts = {
    id: item.id,
    escalationId: item.escalationId,
    taskId: item.taskId,
    text: item.text,
    addedBy: item.addedBy,
    addedAt: item.addedAt.toISOString(),
  };
  if (item.placement === "kept-with-task") {
    return { ...facts, layer: item.layer, placement: item.placement, owner: item.owner };
  }
  const { layer, placement, owner, location } = item;
  if (placement === "applied") return { ...facts, layer, placement, owner, location };
  return { ...facts, layer, placement, owner, location, appended: item.appended };
};
