// What people wrote on a task's pull request and how the server sorts it by who wrote it (ADR 0008
// decision 7): comments of the listed authors go to the executor as quoted data; an unresolved
// review thread of anyone else who may write to the repository goes to the owner, without its
// text; one of anyone who may not is resolved by the server, unread, and reported to the owner.

/** A GitHub account, by its login (case-insensitive on GitHub) and, when known, its database id. */
export interface Account {
  readonly login: string;
  readonly id?: number;
}

/**
 * An author whose comments the executor is given: the owner and the reviewers the owner chose
 * (AI bot accounts included). With an id, the id must match too, so a renamed account whose login
 * someone else took is not taken for the listed one.
 */
export type ListedAuthor = Account;

export const isListedAuthor = (author: Account, listed: readonly ListedAuthor[]): boolean =>
  listed.some(
    (entry) =>
      entry.login.toLowerCase() === author.login.toLowerCase() &&
      (entry.id === undefined || entry.id === author.id),
  );

/** One comment as read from GitHub. `body` is kept for listed authors only (see `readDiscussion`). */
export interface ReadComment {
  readonly id: number;
  readonly author: Account;
  readonly url: string;
  readonly body?: string;
}

export interface ReadThread {
  /** GitHub's node id of the review thread. */
  readonly id: string;
  readonly resolved: boolean;
  readonly path?: string;
  readonly line?: number;
  readonly comments: readonly ReadComment[];
}

export interface ReadReview extends ReadComment {
  /** GitHub's review state (APPROVED, CHANGES_REQUESTED, COMMENTED, ...). */
  readonly state: string;
}

/** The review threads, the reviews and the conversation comments of a pull request. */
export interface PullRequestDiscussion {
  readonly threads: readonly ReadThread[];
  readonly reviews: readonly ReadReview[];
  readonly comments: readonly ReadComment[];
}

export const NO_DISCUSSION: PullRequestDiscussion = { threads: [], reviews: [], comments: [] };

/**
 * Keys of single comments the server keeps as handled (replied to by the executor, or written by
 * the server itself). The three kinds are counted by GitHub separately, so the kind is part of the
 * key.
 */
export const threadCommentKey = (id: number): string => `thread-comment:${String(id)}`;
export const reviewKey = (id: number): string => `review:${String(id)}`;
export const conversationCommentKey = (id: number): string => `comment:${String(id)}`;

/** What the executor replies to: a review thread, a review or a conversation comment. */
export type CommentTarget =
  | { readonly kind: "thread"; readonly id: string }
  | { readonly kind: "review"; readonly id: number }
  | { readonly kind: "comment"; readonly id: number };

const TARGET = /^(?:thread:([A-Za-z0-9_=-]{1,200})|(review|comment):([1-9][0-9]{0,18}))$/;

/** The target as `aiorg reply --to` takes it, e.g. `thread:PRRT_kw...` or `comment:12345`. */
export const formatTarget = (target: CommentTarget): string =>
  `${target.kind}:${String(target.id)}`;

export const parseTarget = (raw: string): CommentTarget | undefined => {
  const match = TARGET.exec(raw);
  if (match === null) return undefined;
  const [, thread, kind, number] = match;
  if (thread !== undefined) return { kind: "thread", id: thread };
  const id = Number(number);
  if (!Number.isSafeInteger(id)) return undefined;
  return kind === "review" ? { kind: "review", id } : { kind: "comment", id };
};

/** Whether a node id may stand in a target (GitHub's node ids are base64url-like). */
export const isThreadId = (raw: string): boolean => /^[A-Za-z0-9_=-]{1,200}$/.test(raw);

/** A listed author's comment handed to the executor, cut to QUOTED_COMMENT_CHARS. */
export interface QuotedComment {
  readonly key: string;
  readonly author: string;
  readonly url: string;
  readonly body: string;
  /** Characters cut from the end of the body. */
  readonly cut?: number;
}

/** One thing the executor is asked to answer: a thread, a review or a conversation comment. */
export type ForwardedItem =
  | {
      readonly target: Extract<CommentTarget, { kind: "thread" }>;
      readonly path?: string;
      readonly line?: number;
      /** The listed authors' comments of the thread, oldest first. */
      readonly comments: readonly QuotedComment[];
    }
  | {
      readonly target: Extract<CommentTarget, { kind: "review" }>;
      readonly state: string;
      readonly comments: readonly [QuotedComment];
    }
  | {
      readonly target: Extract<CommentTarget, { kind: "comment" }>;
      readonly comments: readonly [QuotedComment];
    };

/** A review thread named to the owner (or resolved unread): where it is and who wrote in it. */
export interface ThreadRef {
  readonly id: string;
  readonly url: string;
  /** Logins of the authors outside the list, sorted, without duplicates. */
  readonly authors: readonly string[];
  /** The key the owner was asked about: the thread at its latest comment. */
  readonly askedKey: string;
}

/** Whether an account outside the list may write to the repository, as GitHub answered. */
export type WriteAccess = "write" | "no-write" | "unknown";

/** At most this many items, of at most this many comments each, go into one hand-off. */
export const FORWARDED_ITEMS_MAX = 20;
export const QUOTED_THREAD_COMMENTS_MAX = 20;
export const QUOTED_COMMENT_CHARS = 4000;

const quoted = (key: string, comment: ReadComment): QuotedComment => {
  const body = comment.body ?? "";
  const cut = body.length - QUOTED_COMMENT_CHARS;
  return {
    key,
    author: comment.author.login,
    url: comment.url,
    body: body.slice(0, QUOTED_COMMENT_CHARS),
    ...(cut > 0 ? { cut } : {}),
  };
};

/** Every comment key an item hands over (all of them are handled once the executor replies). */
export const keysOf = (item: ForwardedItem): readonly string[] =>
  item.comments.map((comment) => comment.key);

interface Sorting {
  readonly listed: readonly ListedAuthor[];
  /** Keys of comments already replied to or written by the server. */
  readonly handled: ReadonlySet<string>;
}

/** The authors outside the list of a thread's comments that are not the server's own. */
const outsiders = (thread: ReadThread, { listed, handled }: Sorting): readonly Account[] =>
  thread.comments
    .filter(
      (comment) =>
        !handled.has(threadCommentKey(comment.id)) && !isListedAuthor(comment.author, listed),
    )
    .map((comment) => comment.author);

/** Whether an unresolved thread holds a listed author's comment not handled yet. */
const hasNewListed = (thread: ReadThread, { listed, handled }: Sorting): boolean =>
  thread.comments.some(
    (comment) =>
      isListedAuthor(comment.author, listed) && !handled.has(threadCommentKey(comment.id)),
  );

/**
 * The logins whose write access decides what becomes of an unresolved thread: the outsiders of
 * the threads that have nothing new from a listed author. Asked of GitHub once each.
 */
export const loginsToCheck = (discussion: PullRequestDiscussion, sorting: Sorting): string[] => {
  const logins = discussion.threads
    .filter((thread) => !thread.resolved && !hasNewListed(thread, sorting))
    .flatMap((thread) => outsiders(thread, sorting).map((author) => author.login.toLowerCase()));
  return [...new Set(logins)].sort();
};

export interface SortedDiscussion {
  /** For the executor: every item with a listed author's comment not handled yet. */
  readonly forward: readonly ForwardedItem[];
  /**
   * For the owner: unresolved threads nobody of the organization answers, kept open (an outsider
   * who may write, or whose access is unknown, wrote in it; or it is still open after the
   * executor's reply).
   */
  readonly ownerThreads: readonly ThreadRef[];
  /** For the server to resolve unread: unresolved threads only outsiders who may not write wrote. */
  readonly dismiss: readonly ThreadRef[];
}

/**
 * Sorts what was read of the pull request by who wrote it (ADR 0008 decision 7). `access` holds
 * the answer for every login of `loginsToCheck`, lower-cased; a missing one counts as unknown,
 * which is treated like write access (the thread is left to the owner, never resolved unread).
 * Resolved threads are done with. Only listed authors' comments are quoted.
 */
export const sortDiscussion = (
  discussion: PullRequestDiscussion,
  sorting: Sorting & { readonly access: ReadonlyMap<string, WriteAccess> },
): SortedDiscussion => {
  const { listed, handled, access } = sorting;
  const forward: ForwardedItem[] = [];
  const ownerThreads: ThreadRef[] = [];
  const dismiss: ThreadRef[] = [];
  for (const thread of discussion.threads) {
    if (thread.resolved) continue;
    if (hasNewListed(thread, sorting)) {
      const comments = thread.comments
        .filter((comment) => isListedAuthor(comment.author, listed))
        .slice(-QUOTED_THREAD_COMMENTS_MAX)
        .map((comment) => quoted(threadCommentKey(comment.id), comment));
      forward.push({
        target: { kind: "thread", id: thread.id },
        ...(thread.path === undefined ? {} : { path: thread.path }),
        ...(thread.line === undefined ? {} : { line: thread.line }),
        comments,
      });
      continue;
    }
    const authors = outsiders(thread, sorting);
    const mayWrite = (author: Account) =>
      (access.get(author.login.toLowerCase()) ?? "unknown") !== "no-write";
    const latest = thread.comments.at(-1);
    const refOf = (named: readonly Account[]): ThreadRef => ({
      id: thread.id,
      url: latest?.url ?? thread.comments[0]?.url ?? "",
      authors: [...new Set(named.map((author) => author.login))].sort(),
      askedKey: `${thread.id}@${String(latest?.id ?? 0)}`,
    });
    if (authors.length > 0 && !authors.some(mayWrite)) dismiss.push(refOf(authors));
    // The owner's question names only those who may write (or whose access is unknown): the
    // question is quoted to the executor resumed after the answer, and the logins of those who
    // may not write never go where an agent reads (ADR 0008 decision 23).
    else ownerThreads.push(refOf(authors.filter(mayWrite)));
  }
  for (const review of discussion.reviews) {
    const key = reviewKey(review.id);
    if (!isListedAuthor(review.author, listed) || handled.has(key)) continue;
    if ((review.body ?? "").trim() === "") continue;
    forward.push({
      target: { kind: "review", id: review.id },
      state: review.state,
      comments: [quoted(key, review)],
    });
  }
  for (const comment of discussion.comments) {
    const key = conversationCommentKey(comment.id);
    if (!isListedAuthor(comment.author, listed) || handled.has(key)) continue;
    forward.push({ target: { kind: "comment", id: comment.id }, comments: [quoted(key, comment)] });
  }
  return { forward: forward.slice(0, FORWARDED_ITEMS_MAX), ownerThreads, dismiss };
};

/**
 * Whether the server resolves a review thread after the executor replied to it: only when every
 * comment in it is the listed authors' or the server's own. A thread anyone else wrote in is left
 * open; the watch then sorts it like any other (to the owner, or resolved unread).
 */
export const resolvesAfterReply = (
  authors: readonly Account[],
  listed: readonly ListedAuthor[],
  self: Account,
): boolean =>
  authors.every(
    (author) =>
      isListedAuthor(author, listed) || author.login.toLowerCase() === self.login.toLowerCase(),
  );
