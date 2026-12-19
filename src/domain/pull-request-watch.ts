import type {
  ListedFeedback,
  PullRequestFeedback,
  QuotedComment,
  QuotedThread,
} from "./pull-request-feedback.js";
import { SELF_AUTHOR } from "./pull-request-feedback.js";
import type { PullRequestOutcome } from "./task.js";

/**
 * Why a task's open pull request cannot be merged, as the server's watch sees it (ADR 0008):
 * checks that did not pass, review threads of the listed authors still unresolved, and comments
 * of the listed authors the executor has not had yet. The failing checks are named by the
 * workflows and Apps of the work repository.
 */
export interface PullRequestBlocker {
  /** Sorted, without duplicates. */
  readonly checks: readonly string[];
  readonly threads: readonly QuotedThread[];
  /** New feedback: handed to the executor once, never counted as the same cause again. */
  readonly comments: readonly QuotedComment[];
}

/**
 * How many times the same cause is handed back to the executor after the task's latest decision
 * before the owner is asked instead (ADR 0008 decision 6).
 */
export const PULL_REQUEST_FIX_ATTEMPTS_MAX = 3;

const NOTHING_LISTED: ListedFeedback = { threads: [], comments: [] };

/** The blocker of the failing checks and the listed authors' feedback, in its comparable form. */
export const blockerOf = (
  failedChecks: readonly string[],
  listed: ListedFeedback = NOTHING_LISTED,
): PullRequestBlocker => ({
  checks: [...new Set(failedChecks)].sort(),
  threads: [...listed.threads].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
  comments: listed.comments,
});

/** The blocker of the named failing checks alone. */
export const checksFailed = (names: readonly string[]): PullRequestBlocker => blockerOf(names);

/**
 * A key equal for the same cause and different for different causes: the failing checks and the
 * unresolved threads with the listed authors' comments in them (a listed author writing in a
 * thread is a new cause; the executor's own replies are not, ADR 0008 decision 13, or a reply
 * that leaves a thread open would restart the count forever). New comments are not part of it:
 * they are handed once and never come back. Without threads the key is the one ADR 0008's first
 * cut stored, so counts of earlier hand-offs still match.
 */
export const causeKeyOf = (blocker: PullRequestBlocker): string => {
  const checks = `checks-failed:${JSON.stringify(blocker.checks)}`;
  if (blocker.threads.length === 0) return checks;
  const threads = blocker.threads.map((thread) => [
    thread.id,
    thread.comments
      .filter((comment) => comment.author !== SELF_AUTHOR)
      .map((comment) => comment.url),
  ]);
  return `${checks}|threads:${JSON.stringify(threads)}`;
};

/** Whether the blocker carries feedback the executor has not had yet. */
export const hasNews = (blocker: PullRequestBlocker): boolean => blocker.comments.length > 0;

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
      /** Everything written on the pull request; only the listed authors' part is used. */
      readonly feedback?: PullRequestFeedback;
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
 * going: its fix may be what got merged, and its report is to be the task's result. New feedback
 * of the listed authors is handed back at once. A pull request whose checks failed or whose
 * listed authors' threads are unresolved is handed back when the observation is new, or when the
 * run that took the same observation on has ended without changing it. Nothing is handed back
 * while a question of the task waits for the owner.
 */
export const decideWatchStep = (input: {
  readonly observation: PullRequestObservation;
  readonly last: LastHandoff | undefined;
  readonly awaitsDecision: boolean;
  /** The listed authors' part of the feedback (selectListedFeedback); none when absent. */
  readonly listed?: ListedFeedback;
}): WatchStep => {
  const { observation, last } = input;
  if (observation.state !== "open") {
    if (last?.toExecutor === true && !last.runEnded) return { kind: "none" };
    return { kind: "settle", outcome: observation.state };
  }
  if (input.awaitsDecision) return { kind: "none" };
  const failed = observation.checks === "failure" ? observation.failedChecks : [];
  const blocker = blockerOf(failed, input.listed);
  const blocked = { kind: "blocked", blocker, head: observation.head } as const;
  if (hasNews(blocker)) return blocked;
  if (blocker.checks.length === 0 && blocker.threads.length === 0) return { kind: "none" };
  if (last?.causeKey === causeKeyOf(blocker) && last.head === observation.head && !last.runEnded)
    return { kind: "none" };
  return blocked;
};

/**
 * Whether a blocked pull request goes to the owner rather than back to the executor: the same
 * cause was already handed back PULL_REQUEST_FIX_ATTEMPTS_MAX times since the owner's latest
 * decision on the task (all hand-offs without one). New feedback always goes to the executor.
 */
export const asksOwner = (blocker: PullRequestBlocker, handedBackSinceDecision: number): boolean =>
  !hasNews(blocker) && handedBackSinceDecision >= PULL_REQUEST_FIX_ATTEMPTS_MAX;

/** At most this many failing checks, each cut to CHECK_NAME_SHOWN_MAX, go into the question. */
export const CHECK_NAMES_SHOWN_MAX = 20;
export const CHECK_NAME_SHOWN_MAX = 100;
