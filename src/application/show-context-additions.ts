import type { ContextAddition } from "../domain/context-addition.js";
import type { OrganizationId } from "../domain/ids.js";
import type { ContextAdditionRepository } from "./context-addition-repository.js";

export const showContextAdditions =
  (deps: { readonly additions: ContextAdditionRepository }) =>
  async (input: {
    readonly organizationId: OrganizationId;
  }): Promise<readonly ContextAddition[]> => {
    const rows = await deps.additions.list(input.organizationId);
    return [...rows].sort((a, b) => b.addedAt.getTime() - a.addedAt.getTime());
  };
