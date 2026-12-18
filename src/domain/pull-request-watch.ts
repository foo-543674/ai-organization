import { keysOf, type ForwardedItem, type ThreadRef } from "./pull-request-discussion.js";
import type { PullRequestOutcome } from "./task.js";

/**
 * Why a task's open pull request cannot be merged, as the server's watch sees it (ADR 0008): its
 * head's checks did not pass, it conflicts with its base branch, or the listed authors commented
 * on it (decision 7). The failing checks are named by the workflows and Apps of the work
 * repository; the same set of names is the same cause. The same set of comments is the same cause.
 */
export type ExecutorBlocker =
  | {
      readonly kind: "checks-failed";
      /** Sorted, without duplicates. */
      readonly checks: readonly string[];
    }
  | { readonly kind: "merge-conflict" }
  | {
      readonly kind: "review-comments";
      /** The listed authors' comments the executor is to answer, quoted. */
      readonly items: readonly ForwardedItem[];
    };

/**
 * A cause put to the owner only, never to the executor: review threads of authors outside the list
 * who may write to the repository (or whose access is unknown), left open (ADR 0008 decision 7).
 */
export interface UnresolvedThreads {
  readonly kind: "unresolved-threads";
  readonly threads: readonly ThreadRef[];
}

export type PullRequestBlocker = ExecutorBlocker | UnresolvedThreads;

/**
 * How many times the same cause is handed back to the executor after the task's latest decision
 * before the owner is asked instead (ADR 0008 decision 6).
 */
export const PULL_REQUEST_FIX_ATTEMPTS_MAX = 3;

/** The blocker for the named failing checks, in its comparable form. */
export const checksFailed = (names: readonly string[]): ExecutorBlocker => ({
  kind: "checks-failed",
  checks: [...new Set(names)].sort(),
});

/** The blocker of a pull request that conflicts with its base branch. */
export const mergeConflict: ExecutorBlocker = { kind: "merge-conflict" };

/** The comment keys of the items, sorted: the same comments are the same cause. */
export const commentKeysOf = (items: readonly ForwardedItem[]): readonly string[] =>
  [...new Set(items.flatMap(keysOf))].sort();

/** A key equal for the same cause and different for different causes. */
export const causeKeyOf = (blocker: PullRequestBlocker): string => {
  switch (blocker.kind) {
    case "checks-failed":
      return `${blocker.kind}:${JSON.stringify(blocker.checks)}`;
    case "merge-conflict":
      return blocker.kind;
    case "review-comments":
      return `${blocker.kind}:${JSON.stringify(commentKeysOf(blocker.items))}`;
    case "unresolved-threads":
      return `${blocker.kind}:${JSON.stringify(blocker.threads.map((thread) => thread.askedKey).sort())}`;
  }
};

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
  /** The comment keys it handed over, for review comments. */
  readonly commentKeys?: readonly string[];
}

/** What the watch made of the pull request's comments this time (see `sortDiscussion`). */
export interface DiscussionFindings {
  /** The listed authors' comments not handled yet. */
  readonly forward: readonly ForwardedItem[];
  /** Threads to name to the owner that were not named to the owner before. */
  readonly ownerThreads: readonly ThreadRef[];
}

export type WatchStep =
  | { readonly kind: "settle"; readonly outcome: PullRequestOutcome }
  | { readonly kind: "none" }
  /** Hand the cause back: to the executor, or to the owner (see `asksOwner`). */
  | { readonly kind: "blocked"; readonly blocker: ExecutorBlocker; readonly head: string }
  /** Name the threads to the owner, who decides; nothing goes to the executor. */
  | { readonly kind: "ask-owner"; readonly blocker: UnresolvedThreads; readonly head: string };

/**
 * Decides what the watch does about one task awaiting its pull request. A merged or closed pull
 * request finishes the task, but not while the executor's run on the last hand-off is still
 * going: its fix may be what got merged, and its report is to be the task's result. A blocked
 * pull request is handed back when the observation is new, or when the run that took the same
 * observation on has ended without changing it. A conflict with the base branch comes first: the
 * checks of a head that cannot be merged are not worth fixing before it is merged with its base.
 * The listed authors' comments come next, before the checks: fixing them changes the head anyway.
 * While the run on the last hand-off of comments is going, the comments it has not replied to yet
 * are not handed again. Threads for the owner are named only when nothing is left for the
 * executor, since the question stops every hand-off until it is answered. Nothing is handed back
 * while a question of the task waits for the owner.
 */
export const decideWatchStep = (input: {
  readonly observation: PullRequestObservation;
  readonly last: LastHandoff | undefined;
  readonly awaitsDecision: boolean;
  readonly discussion?: DiscussionFindings;
}): WatchStep => {
  const { observation, last } = input;
  if (observation.state !== "open") {
    if (last?.toExecutor === true && !last.runEnded) return { kind: "none" };
    return { kind: "settle", outcome: observation.state };
  }
  if (input.awaitsDecision) return { kind: "none" };
  const forward = input.discussion?.forward ?? [];
  const blocker: ExecutorBlocker | undefined =
    observation.conflicts === "yes"
      ? mergeConflict
      : forward.length > 0
        ? { kind: "review-comments", items: forward }
        : observation.checks === "failure"
          ? checksFailed(observation.failedChecks)
          : undefined;
  if (blocker !== undefined) {
    const causeKey = causeKeyOf(blocker);
    if (last?.causeKey === causeKey && last.head === observation.head && !last.runEnded)
      return { kind: "none" };
    const running = last !== undefined && last.toExecutor && !last.runEnded;
    if (running && blocker.kind === "review-comments" && last.commentKeys !== undefined) {
      const taken = new Set(last.commentKeys);
      if (commentKeysOf(blocker.items).every((key) => taken.has(key))) return { kind: "none" };
    }
    return { kind: "blocked", blocker, head: observation.head };
  }
  const threads = input.discussion?.ownerThreads ?? [];
  if (threads.length === 0) return { kind: "none" };
  // While a run on the last hand-off is going, a thread it answered may not be resolved yet
  // (the reply is marked before the server resolves the thread): wait for the run to end.
  if (last?.toExecutor === true && !last.runEnded) return { kind: "none" };
  return {
    kind: "ask-owner",
    blocker: { kind: "unresolved-threads", threads },
    head: observation.head,
  };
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
