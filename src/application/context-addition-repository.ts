import type { ContextAddition } from "../domain/context-addition.js";
import type { ContextAdditionId, OrganizationId } from "../domain/ids.js";

export interface ContextAdditionRepository {
  record(addition: ContextAddition): Promise<void>;
  list(organizationId: OrganizationId): Promise<readonly ContextAddition[]>;
}

export interface ContextAdditionIdIssuer {
  issue(): ContextAdditionId;
}
