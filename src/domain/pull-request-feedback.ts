/**
 * What people wrote on a task's pull request, as the server's watch reads it (ADR 0008 decision
 * 11): review threads, review bodies and the pull request's own comments. Only the feedback of
 * the authors the Organization lists ever reaches an agent; nobody else's text is kept.
 */

/** One comment as GitHub gives it. `author` is a lower-case login (bots as `<name>[bot]`). */
export interface FeedbackComment {
  /** "comment-<n>" for a pull request comment, "review-<n>" for a review's body. */
  readonly id: string;
  /** Undefined when GitHub shows no author (a deleted account). */
  readonly author: string | undefined;
  /** Whether the Organization's own App wrote it (the executor's earlier replies). */
  readonly bySelf: boolean;
  readonly url: string;
  readonly body: string;
}

/** One review thread with its comments, oldest first. */
export interface ReviewThread {
  /** GitHub's node id of the thread; the executor replies to it by this id. */
  readonly id: string;
  readonly resolved: boolean;
  readonly path?: string;
  readonly line?: number;
  readonly comments: readonly Omit<FeedbackComment, "id">[];
}

export interface PullRequestFeedback {
  readonly threads: readonly ReviewThread[];
  /** Reviews' bodies and the pull request's comments. */
  readonly comments: readonly FeedbackComment[];
}

export const NO_FEEDBACK: PullRequestFeedback = { threads: [], comments: [] };

/** A comment quoted to the executor. Its body is cut to QUOTED_BODY_MAX characters. */
export interface QuotedComment {
  readonly id: string;
  readonly author: string;
  readonly url: string;
  readonly body: string;
}

/** An unresolved thread quoted to the executor, with only its listed authors' and own comments. */
export interface QuotedThread {
  readonly id: string;
  readonly path?: string;
  readonly line?: number;
  readonly comments: readonly Omit<QuotedComment, "id">[];
}

/** What of the feedback is handed to the executor. */
export interface ListedFeedback {
  /** Unresolved threads a listed author took part in: they block until resolved. */
  readonly threads: readonly QuotedThread[];
  /** Listed authors' comments and review bodies not handed to the executor before. */
  readonly comments: readonly QuotedComment[];
}

/** Bounds on what is quoted, so one pull request cannot flood the executor's description. */
export const QUOTED_BODY_MAX = 4000;
export const QUOTED_THREADS_MAX = 30;
export const QUOTED_THREAD_LISTED_COMMENTS_MAX = 20;
export const QUOTED_THREAD_OWN_REPLIES_MAX = 10;
export const QUOTED_COMMENTS_MAX = 30;

/**
 * The author shown for the Organization's own App in quotes. It cannot be a GitHub login (logins
 * have no spaces or parentheses), so it also marks the App's comments in a quoted thread.
 */
export const SELF_AUTHOR = "(you, through aiorg)";

const cut = (body: string): string =>
  body.length <= QUOTED_BODY_MAX
    ? body
    : `${body.slice(0, QUOTED_BODY_MAX)}\n[cut: ${String(body.length - QUOTED_BODY_MAX)} more characters]`;

/**
 * Picks what the executor gets: the unresolved threads a listed author wrote in (quoting only the
 * listed authors' comments and the App's own), and the listed authors' comments and review
 * bodies whose ids are not in `handed`. Empty bodies (a review with only threads) are skipped.
 * Comments by anyone else, and threads only others wrote in, are dropped unread.
 */
export const selectListedFeedback = (
  feedback: PullRequestFeedback,
  listedAuthors: ReadonlySet<string>,
  handed: ReadonlySet<string>,
): ListedFeedback => {
  const isListed = (comment: { author: string | undefined; bySelf: boolean }): boolean =>
    !comment.bySelf && comment.author !== undefined && listedAuthors.has(comment.author);
  const threads = feedback.threads
    .filter((thread) => !thread.resolved && thread.comments.some(isListed))
    .slice(0, QUOTED_THREADS_MAX)
    .map((thread): QuotedThread => {
      // The listed authors' comments and the App's own replies are bounded apart, so replies the
      // executor adds can never push a listed comment out (the thread's cause key is built from
      // the listed ones, ADR 0008 decision 13).
      const listedKept = new Set(
        thread.comments.filter(isListed).slice(-QUOTED_THREAD_LISTED_COMMENTS_MAX),
      );
      const ownKept = new Set(
        thread.comments.filter((comment) => comment.bySelf).slice(-QUOTED_THREAD_OWN_REPLIES_MAX),
      );
      const kept = thread.comments
        .filter((comment) => listedKept.has(comment) || ownKept.has(comment))
        .map((comment) => ({
          author: comment.bySelf ? SELF_AUTHOR : (comment.author ?? ""),
          url: comment.url,
          body: cut(comment.body),
        }));
      return {
        id: thread.id,
        ...(thread.path === undefined ? {} : { path: thread.path }),
        ...(thread.line === undefined ? {} : { line: thread.line }),
        comments: kept,
      };
    });
  const comments = feedback.comments
    .filter((comment) => isListed(comment) && !handed.has(comment.id) && comment.body.trim() !== "")
    .slice(0, QUOTED_COMMENTS_MAX)
    .map((comment) => ({
      id: comment.id,
      author: comment.author ?? "",
      url: comment.url,
      body: cut(comment.body),
    }));
  return { threads, comments };
};
