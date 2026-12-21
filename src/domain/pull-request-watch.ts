import { keysOf, type ForwardedItem, type ThreadRef } from "./pull-request-discussion.js";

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

/**
 * Why GitHub does not merge a pull request that nothing is left to fix for the executor, when the
 * reason is outside the executor's authority (ADR 0008 decisions 4 and 5): it is a draft, its base
 * moved on and the rules want the latest base, it waits for a code owner's approval or another
 * required review, a review asked for changes, or GitHub blocks it for a reason the server cannot
 * read (another condition of the rules, such as a commit status, a deployment or signatures).
 */
export type MergeRequirement =
  | "draft"
  | "behind-base"
  | "code-owner-review"
  | "review-required"
  | "changes-requested"
  | "blocked";

/** A cause put to the owner only: the merge waits for something only the owner can give. */
export interface MergeRequirements {
  readonly kind: "merge-requirements";
  /** Sorted, without duplicates, never empty. */
  readonly reasons: readonly MergeRequirement[];
}

/** The causes put to the owner instead of the executor. */
export type OwnerBlocker = UnresolvedThreads | MergeRequirements;

export type PullRequestBlocker = ExecutorBlocker | OwnerBlocker;

/** Whether the cause goes to the executor (rather than only to the owner). */
export const isExecutorBlocker = (blocker: PullRequestBlocker): blocker is ExecutorBlocker =>
  blocker.kind !== "unresolved-threads" && blocker.kind !== "merge-requirements";

/** The merge requirements in their comparable form. */
export const mergeRequirements = (reasons: readonly MergeRequirement[]): MergeRequirements => ({
  kind: "merge-requirements",
  reasons: [...new Set(reasons)].sort(),
});

/**
 * Whether the work repository allows GitHub's auto-merge, as the server read it this time (ADR
 * 0009: the server follows the work repository's own merge rules). `allowed`: the server reserves
 * auto-merge, or merges a pull request GitHub already finds mergeable, and asks the owner for what
 * only the owner can give. `not-allowed`: the repository's own process merges or closes the pull
 * request; the server never reserves nor merges, and asks nothing about the merge. `unknown`: the
 * setting could not be read; the server does neither until it reads it again.
 */
export type RepositoryAutoMerge = "allowed" | "not-allowed" | "unknown";

/**
 * GitHub's view of whether a pull request can be merged (GraphQL `mergeStateStatus`,
 * `reviewDecision` and friends), read by the server's watch for an open pull request.
 */
export interface MergeState {
  readonly draft: boolean;
  /** The files the pull request changes against its base (0: its change is in the base already). */
  readonly changedFiles: number;
  readonly status: "behind" | "blocked" | "clean" | "dirty" | "has-hooks" | "unknown" | "unstable";
  readonly review: "approved" | "changes-requested" | "review-required" | "none";
  /** Whether a review requested from a code owner (CODEOWNERS) is still pending. */
  readonly codeOwnerRequested: boolean;
  /** Whether auto-merge is reserved on it. */
  readonly autoMergeReserved: boolean;
}

/**
 * How long GitHub may block a pull request for no reason the server can read, with its checks
 * passed, before the owner is asked: such a block may be a commit status or another check that is
 * about to pass (the server reads check runs, not commit statuses). NOTE: provisional (ADR 0008
 * decision 26); chosen without observation. Change it when the owner sees questions about blocks
 * that went away by themselves, or waits too long for one that does not.
 */
export const UNEXPLAINED_BLOCK_GRACE_MS = 30 * 60 * 1000;

/**
 * Whether GitHub blocks the pull request for no reason the server can read (see
 * `mergeRequirementsOf`): the watch times how long this lasts on the same head.
 */
export const blockedUnexplained = (merge: MergeState): boolean =>
  merge.status === "blocked" &&
  !merge.draft &&
  merge.review !== "review-required" &&
  merge.review !== "changes-requested";

/**
 * What only the owner can give for the pull request to be merged, when the repository allows
 * auto-merge; nothing otherwise (its own process decides, and its conditions may differ from what
 * GitHub shows; or the setting is unknown this time). An unexplained block counts only once it
 * lasted UNEXPLAINED_BLOCK_GRACE_MS with the checks passed and no review thread open (the threads
 * have their own cause).
 */
export const mergeRequirementsOf = (input: {
  readonly autoMerge: RepositoryAutoMerge;
  readonly merge: MergeState;
  readonly checks: "pending" | "success" | "failure";
  readonly openThreads: boolean;
  /** How long the same head has been blocked with nothing else to explain it, so far. */
  readonly unexplainedBlockMs: number;
}): readonly MergeRequirement[] => {
  if (input.autoMerge !== "allowed") return [];
  const { merge } = input;
  const reasons: MergeRequirement[] = [];
  if (merge.draft) reasons.push("draft");
  if (merge.status === "behind") reasons.push("behind-base");
  if (merge.review === "review-required")
    reasons.push(merge.codeOwnerRequested ? "code-owner-review" : "review-required");
  if (merge.review === "changes-requested") reasons.push("changes-requested");
  if (
    reasons.length === 0 &&
    blockedUnexplained(merge) &&
    input.checks === "success" &&
    !input.openThreads &&
    input.unexplainedBlockMs >= UNEXPLAINED_BLOCK_GRACE_MS
  )
    reasons.push("blocked");
  return mergeRequirements(reasons).reasons;
};

/** The key the owner was asked about the merge requirements under, for the head (asked once). */
export const mergeRequirementsAskedKey = (blocker: MergeRequirements, head: string): string =>
  `merge-requirements:${blocker.reasons.join(",")}@${head}`;

/**
 * What the server does itself to get the pull request merged when the repository allows
 * auto-merge (ADR 0008 decision 25, ADR 0009), when nothing is left for the executor: reserve
 * auto-merge on it, or, when GitHub already finds it mergeable (auto-merge cannot be reserved
 * then; the gh CLI merges such a pull request directly the same way, CLEAN, HAS_HOOKS and UNSTABLE
 * alike) and every check run of its head passed, merge it at that head. UNSTABLE means only
 * checks the rules do not require fail (GitHub's auto-merge would merge it too); with every check
 * run passed, those are commit statuses the server cannot read. NOTE: unverified that GitHub
 * refuses to reserve auto-merge in these states (read in the gh CLI's source,
 * pkg/cmd/pr/merge/merge.go, not observed). Check: call enablePullRequestAutoMerge on a CLEAN pull
 * request of a trial repository.
 */
export type MergeAction =
  | { readonly kind: "none" }
  | { readonly kind: "reserve-auto-merge" }
  | { readonly kind: "merge"; readonly head: string };

export const decideMergeAction = (input: {
  readonly autoMerge: RepositoryAutoMerge;
  readonly observation: PullRequestObservation;
  readonly merge: MergeState;
}): MergeAction => {
  const { observation, merge } = input;
  if (input.autoMerge !== "allowed" || observation.state !== "open") return { kind: "none" };
  if (merge.draft || merge.autoMergeReserved || merge.changedFiles === 0) return { kind: "none" };
  switch (merge.status) {
    case "clean":
    case "has-hooks":
    case "unstable":
      return observation.checks === "success" && observation.conflicts === "no"
        ? { kind: "merge", head: observation.head }
        : { kind: "none" };
    case "dirty":
      return { kind: "none" };
    case "behind":
    case "blocked":
    case "unknown":
      return { kind: "reserve-auto-merge" };
  }
};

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
    case "merge-requirements":
      return `${blocker.kind}:${JSON.stringify(blocker.reasons)}`;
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
  /** Whether any review thread is unresolved (whoever wrote it, named to the owner or not). */
  readonly openThreads: boolean;
}

/** What the watch made of GitHub's merge state this time (see `mergeRequirementsOf`). */
export interface MergeFindings {
  readonly state: MergeState;
  /** The requirements to name to the owner that were not named for this head before. */
  readonly requirements: readonly MergeRequirement[];
  /**
   * Whether the pull request no longer changes anything against its base, as GitHub said on two
   * reads in a row for the same head while its merge state was known (`unchangedConfirmed`).
   */
  readonly unchanged: boolean;
}

/**
 * Whether a read that says the pull request changes no file confirms the read before it: GitHub
 * computes the diff after a push, so one read of 0 (or one while its merge state is still
 * unknown) may be a value not yet computed. NOTE: unverified whether GitHub ever answers 0 changed
 * files for a pull request that changes some; requiring the same head twice in a row bounds the
 * risk to a value that stayed wrong for a whole watch interval. Check: push to a pull request and
 * read `changedFiles` right away (ADR 0008 decision 27).
 */
export const unchangedConfirmed = (
  previous: { readonly head: string } | undefined,
  head: string,
  merge: MergeState,
): boolean => merge.changedFiles === 0 && merge.status !== "unknown" && previous?.head === head;

export type WatchStep =
  | { readonly kind: "settle"; readonly outcome: "merged" | "closed" }
  /**
   * Close the open pull request, which changes no file against its base any more (its change got
   * into the base another way), and finish the task (ADR 0008 decision 27).
   */
  | { readonly kind: "close-unchanged" }
  | { readonly kind: "none" }
  /** Hand the cause back: to the executor, or to the owner (see `asksOwner`). */
  | { readonly kind: "blocked"; readonly blocker: ExecutorBlocker; readonly head: string }
  /** Name the cause to the owner, who decides; nothing goes to the executor. */
  | { readonly kind: "ask-owner"; readonly blocker: OwnerBlocker; readonly head: string };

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
 * while a question of the task waits for the owner. An open pull request that changes no file any
 * more is closed (once the run on the last hand-off ended, as for a merge). The merge requirements
 * only the owner can give come last, once the checks of the head passed and nothing is left for
 * the executor or running.
 */
export const decideWatchStep = (input: {
  readonly observation: PullRequestObservation;
  readonly last: LastHandoff | undefined;
  readonly awaitsDecision: boolean;
  readonly discussion?: DiscussionFindings;
  readonly merge?: MergeFindings;
}): WatchStep => {
  const { observation, last } = input;
  const running = last !== undefined && last.toExecutor && !last.runEnded;
  if (observation.state !== "open") {
    if (running) return { kind: "none" };
    return { kind: "settle", outcome: observation.state };
  }
  if (input.merge?.unchanged === true)
    return running ? { kind: "none" } : { kind: "close-unchanged" };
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
    if (running && blocker.kind === "review-comments" && last.commentKeys !== undefined) {
      const taken = new Set(last.commentKeys);
      if (commentKeysOf(blocker.items).every((key) => taken.has(key))) return { kind: "none" };
    }
    return { kind: "blocked", blocker, head: observation.head };
  }
  // While a run on the last hand-off is going, a thread it answered may not be resolved yet
  // (the reply is marked before the server resolves the thread), and its push may still change
  // the head: wait for the run to end before asking the owner anything.
  if (running) return { kind: "none" };
  const threads = input.discussion?.ownerThreads ?? [];
  if (threads.length > 0)
    return {
      kind: "ask-owner",
      blocker: { kind: "unresolved-threads", threads },
      head: observation.head,
    };
  const requirements = input.merge?.requirements ?? [];
  if (requirements.length === 0 || observation.checks !== "success") return { kind: "none" };
  return {
    kind: "ask-owner",
    blocker: mergeRequirements(requirements),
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
