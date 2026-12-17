import type { AgentId, EscalationId, OrganizationId, TaskId } from "./ids.js";
import { err, ok, type Result } from "./result.js";
import type { WorkflowFinding } from "./workflow-finding.js";

/**
 * A push held for the owner's approval: its commits change a workflow (or an action) in a way
 * that may reach the Organization's secrets (ADR 0007, the owner's decision of 2026-12-17). The
 * owner answers the escalation it raised; only an approval lets the server push, and only the
 * very commits that were held (`head` on top of `base`).
 */
interface PushHoldFacts {
  readonly escalationId: EscalationId;
  readonly organizationId: OrganizationId;
  readonly taskId: TaskId;
  /** The executor the push was for (the escalation's raiser). */
  readonly agentId: AgentId;
  /** The commit that would become the head of the task's branch. */
  readonly head: string;
  /** The last public commit of the task's branch when the push was held. */
  readonly base: string;
  /** What made the push wait, as shown to the owner: the first PUSH_HOLD_FINDINGS_KEPT. */
  readonly findings: readonly WorkflowFinding[];
  /** How many findings there were in all (at least the ones kept). */
  readonly findingCount: number;
}

/**
 * How many findings a hold keeps for the owner's screen. A workflow can be long; the owner needs
 * enough to see what to look at, and the count of the rest.
 */
export const PUSH_HOLD_FINDINGS_KEPT = 100;

/** The findings a hold keeps, and how many there were in all. */
export const keepFindings = (
  findings: readonly WorkflowFinding[],
): Pick<PushHoldFacts, "findings" | "findingCount"> => ({
  findings: findings.slice(0, PUSH_HOLD_FINDINGS_KEPT),
  findingCount: findings.length,
});

/** What happened when the server tried to push an approved hold. */
export type ApprovedPush =
  /** Not tried yet (the server stopped in between), or tried and failed: it may be tried again. */
  | { readonly kind: "not-pushed"; readonly failure?: string }
  | { readonly kind: "pushed" }
  /** The task's commits were no longer the held ones: the approval is spent. */
  | { readonly kind: "changed" };

export type PushHold =
  | (PushHoldFacts & { readonly state: "awaiting" })
  | (PushHoldFacts & { readonly state: "rejected" })
  | (PushHoldFacts & { readonly state: "approved"; readonly push: ApprovedPush });

export type AwaitingPushHold = Extract<PushHold, { readonly state: "awaiting" }>;

export type PushDecision = "approved" | "rejected";

/** What a push of `head` on top of `base` does, given the task's latest hold. */
export type HeldPushStep =
  | { readonly kind: "ask-owner" }
  | { readonly kind: "wait"; readonly hold: PushHold }
  | { readonly kind: "refuse"; readonly hold: PushHold }
  | { readonly kind: "push"; readonly hold: PushHold };

/** Whether the hold was for exactly these commits. */
export const holdsCommits = (hold: PushHold, head: string, base: string): boolean =>
  hold.head === head && hold.base === base;

/**
 * The next step for a push that needs the owner's approval. The owner is asked once per held
 * commit: asking again for the same commits waits for (or reuses) the answer already given. A
 * spent or a pushed approval, or other commits, need a new question.
 */
export const nextHeldPushStep = (
  latest: PushHold | undefined,
  head: string,
  base: string,
): HeldPushStep => {
  if (latest === undefined || !holdsCommits(latest, head, base)) return { kind: "ask-owner" };
  switch (latest.state) {
    case "awaiting":
      return { kind: "wait", hold: latest };
    case "rejected":
      return { kind: "refuse", hold: latest };
    case "approved":
      return latest.push.kind === "not-pushed"
        ? { kind: "push", hold: latest }
        : { kind: "ask-owner" };
  }
};

export interface PushHoldAlreadyDecided {
  readonly kind: "push-already-decided";
}

/** Records the owner's answer to a held push. */
export const decidePushHold = (
  hold: PushHold,
  decision: PushDecision,
): Result<PushHold, PushHoldAlreadyDecided> => {
  if (hold.state !== "awaiting") return err({ kind: "push-already-decided" });
  return ok(
    decision === "approved"
      ? { ...hold, state: "approved", push: { kind: "not-pushed" } }
      : { ...hold, state: "rejected" },
  );
};
