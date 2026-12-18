import { err, ok, type Result } from "./result.js";

declare const brand: unique symbol;
type Brand<T, Name extends string> = T & { readonly [brand]: Name };

export type ContextAdditionId = Brand<string, "ContextAdditionId">;
export type EscalationId = Brand<string, "EscalationId">;
export type TaskId = Brand<string, "TaskId">;
export type AgentId = Brand<string, "AgentId">;
export type OrganizationId = Brand<string, "OrganizationId">;
/** One observation of a blocked pull request the server's watch acted on (ADR 0008). */
export type PullRequestHandoffId = Brand<string, "PullRequestHandoffId">;

export interface InvalidId {
  readonly kind: "invalid-id";
  readonly reason: "empty" | "too-long" | "invalid-characters";
}

export const ID_MAX_LENGTH = 128;
const ID_PATTERN = /^[A-Za-z0-9._:-]+$/;

const parseId = (raw: string): Result<string, InvalidId> => {
  const value = raw.trim();
  if (value.length === 0) return err({ kind: "invalid-id", reason: "empty" });
  if (value.length > ID_MAX_LENGTH) return err({ kind: "invalid-id", reason: "too-long" });
  if (!ID_PATTERN.test(value)) return err({ kind: "invalid-id", reason: "invalid-characters" });
  return ok(value);
};

export const parseTaskId = (raw: string): Result<TaskId, InvalidId> =>
  parseId(raw) as Result<TaskId, InvalidId>;

export const parseAgentId = (raw: string): Result<AgentId, InvalidId> =>
  parseId(raw) as Result<AgentId, InvalidId>;

export const parseOrganizationId = (raw: string): Result<OrganizationId, InvalidId> =>
  parseId(raw) as Result<OrganizationId, InvalidId>;

export const parseEscalationId = (raw: string): Result<EscalationId, InvalidId> =>
  parseId(raw) as Result<EscalationId, InvalidId>;

export const parseContextAdditionId = (raw: string): Result<ContextAdditionId, InvalidId> =>
  parseId(raw) as Result<ContextAdditionId, InvalidId>;
