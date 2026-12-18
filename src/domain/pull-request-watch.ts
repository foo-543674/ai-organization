import type { PullRequestOutcome } from "./task.js";

/**
 * Why a task's open pull request cannot be merged, as the server's watch sees it (ADR 0008): its
 * head's checks did not pass, or it conflicts with its base branch. The failing checks are named
 * by the workflows and Apps of the work repository; the same set of names is the same cause.
 */
export type PullRequestBlocker =
  | {
      readonly kind: "checks-failed";
      /** Sorted, without duplicates. */
      readonly checks: readonly string[];
    }
  | { readonly kind: "merge-conflict" };

/**
 * How many times the same cause is handed back to the executor after the task's latest decision
 * before the owner is asked instead (ADR 0008 decision 6).
 */
export const PULL_REQUEST_FIX_ATTEMPTS_MAX = 3;

/** The blocker for the named failing checks, in its comparable form. */
export const checksFailed = (names: readonly string[]): PullRequestBlocker => ({
  kind: "checks-failed",
  checks: [...new Set(names)].sort(),
});

/** The blocker of a pull request that conflicts with its base branch. */
export const mergeConflict: PullRequestBlocker = { kind: "merge-conflict" };

/** A key equal for the same cause and different for different causes. */
export const causeKeyOf = (blocker: PullRequestBlocker): string =>
  blocker.kind === "checks-failed"
    ? `${blocker.kind}:${JSON.stringify(blocker.checks)}`
    : blocker.kind;

/** What the watch read of a task's pull request. */
export type PullRequestObservation =
  | { readonly state: "merged" }
  | { readonly state: "closed" }
  | {
      readonly state: "open";
      /** The commit at the head of the pull request. */
      readonly head: string;
      readonly checks: "pending" | "success" | "failure";
      /** Completed checks of the head that did not pass. */
      readonly failedChecks: readonly string[];
      /**
       * Whether it conflicts with its base branch. GitHub works this out in the background, so
       * "unknown" (not worked out yet) is not a conflict; a later step reads it again.
       */
      readonly conflicts: "yes" | "no" | "unknown";
    };

/** The last observation the watch acted on for a task (handed to the executor or to the owner). */
export interface LastHandoff {
  readonly causeKey: string;
  readonly head: string;
  /** Whether it went to the executor (a `pull-request-blocked` event) rather than to the owner. */
  readonly toExecutor: boolean;
  /** Whether the agent run that took it on has ended (so the same observation may go again). */
  readonly runEnded: boolean;
}

export type WatchStep =
  | { readonly kind: "settle"; readonly outcome: PullRequestOutcome }
  | { readonly kind: "none" }
  /** Hand the cause back: to the executor, or to the owner (see `asksOwner`). */
  | { readonly kind: "blocked"; readonly blocker: PullRequestBlocker; readonly head: string };

/**
 * Decides what the watch does about one task awaiting its pull request. A merged or closed pull
 * request finishes the task, but not while the executor's run on the last hand-off is still
 * going: its fix may be what got merged, and its report is to be the task's result. A blocked
 * pull request is handed back when the observation is new, or when the run that took the same
 * observation on has ended without changing it. A conflict with the base branch comes first: the
 * checks of a head that cannot be merged are not worth fixing before it is merged with its base.
 * Nothing is handed back while a question of the task waits for the owner.
 */
export const decideWatchStep = (input: {
  readonly observation: PullRequestObservation;
  readonly last: LastHandoff | undefined;
  readonly awaitsDecision: boolean;
}): WatchStep => {
  const { observation, last } = input;
  if (observation.state !== "open") {
    if (last?.toExecutor === true && !last.runEnded) return { kind: "none" };
    return { kind: "settle", outcome: observation.state };
  }
  if (input.awaitsDecision) return { kind: "none" };
  const blocker =
    observation.conflicts === "yes"
      ? mergeConflict
      : observation.checks === "failure"
        ? checksFailed(observation.failedChecks)
        : undefined;
  if (blocker === undefined) return { kind: "none" };
  const causeKey = causeKeyOf(blocker);
  if (last?.causeKey === causeKey && last.head === observation.head && !last.runEnded)
    return { kind: "none" };
  return { kind: "blocked", blocker, head: observation.head };
};

/**
 * Whether a blocked pull request goes to the owner rather than back to the executor: the same
 * cause was already handed back PULL_REQUEST_FIX_ATTEMPTS_MAX times since the owner's latest
 * decision on the task (all hand-offs without one).
 */
export const asksOwner = (handedBackSinceDecision: number): boolean =>
  handedBackSinceDecision >= PULL_REQUEST_FIX_ATTEMPTS_MAX;

/** At most this many failing checks, each cut to CHECK_NAME_SHOWN_MAX, go into the question. */
export const CHECK_NAMES_SHOWN_MAX = 20;
export const CHECK_NAME_SHOWN_MAX = 100;
