import { sign } from "node:crypto";
import { z } from "zod";
import type { Account } from "../../domain/pull-request-discussion.js";
import { err, ok, type Result } from "../../domain/result.js";

/** The Organization's GitHub App and the one repository its tokens are issued for (ADR 0007). */
export interface GitHubAppSettings {
  /** REST API root without a trailing slash, e.g. https://api.github.com. */
  readonly apiUrl: string;
  readonly appId: string;
  /** Looked up from the repository when absent. */
  readonly installationId?: number;
  /** Reads the App's private key (PEM). Called for each token, so a replaced key is used. */
  readonly privateKey: () => Promise<string>;
  readonly owner: string;
  readonly repository: string;
}

/**
 * What an installation token may do: write the repository's contents and pull requests, and read
 * its checks and Actions logs. Issued for the configured repository only, for each operation.
 */
export const TOKEN_PERMISSIONS = {
  contents: "write",
  pull_requests: "write",
  checks: "read",
  actions: "read",
} as const;

/**
 * Added for a push that changes workflows or actions (the owner gave the App Workflows write,
 * 2026-12-17). Such a push goes out only after the content checks, and after the owner's
 * approval when its workflows may reach secrets (ADR 0007).
 */
export const WORKFLOW_PERMISSIONS = { workflows: "write" } as const;

/**
 * What a token for the server's watch of the tasks' pull requests may do: read pull requests
 * (their comments included) and checks (ADR 0008 decision 3), and the repository's metadata, which
 * answers whether an author may write to it (decision 7; every App has it). NOTE: unverified that
 * `metadata: read` is enough for GET /repos/{owner}/{repo}/collaborators/{user}/permission with an
 * installation token (GitHub's REST reference names it for fine-grained tokens). Check: issue a
 * watch token in the box and ask for the owner's permission.
 */
export const WATCH_PERMISSIONS = {
  pull_requests: "read",
  checks: "read",
  metadata: "read",
} as const;

/**
 * What a token for cloning and fetching may do: read the repository's contents, nothing else
 * (ADR 0006 decision 1, ADR 0007 decision 1). It lets the server clone a repository only the
 * Organization can see.
 */
export const READ_PERMISSIONS = { contents: "read" } as const;

/** The HTTP Authorization header value git sends with an installation token over https. */
export const gitAuthorization = (token: string): string =>
  `Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`;

export interface PullRequest {
  readonly number: number;
  readonly url: string;
  readonly nodeId: string;
}

/**
 * An open pull request as the list answers it. The title and body are only needed to show them
 * (`aiorg pr --show`), so a list item without them still serves opening and updating.
 */
export type OpenPullRequest = PullRequest & {
  readonly title?: string;
  readonly body?: string;
};

export interface CheckAnnotation {
  readonly path: string;
  readonly line?: number;
  readonly level: string;
  readonly message: string;
}

export interface CheckRunOutput {
  readonly title?: string;
  readonly summary?: string;
  readonly text?: string;
  readonly annotationsCount: number;
}

export interface CheckRun {
  readonly output?: CheckRunOutput;
  readonly id: number;
  readonly name: string;
  readonly status: string;
  readonly conclusion: string | null;
  /** The GitHub App that ran the check; `github-actions` for Actions jobs. */
  readonly app: string | undefined;
}

/** A pull request as the server's watch reads it (ADR 0008). */
export interface PullRequestState {
  readonly state: "open" | "closed";
  readonly merged: boolean;
  /** The commit at the head of the pull request. */
  readonly head: string;
  /**
   * GitHub's `mergeable`: false when the pull request conflicts with its base branch, null while
   * GitHub has not worked it out yet (it starts on a read of the pull request).
   */
  readonly mergeable: boolean | null;
  /** The node id GraphQL mutations (auto-merge) name the pull request by. */
  readonly nodeId: string;
}

/**
 * GitHub's merge state of a pull request, as GraphQL answers it (ADR 0008 decisions 25-27). Read
 * with the watch's read-only token (`pull_requests: read`; the fields are those of the
 * PullRequest object in GitHub's GraphQL reference, read 2026-12-19).
 */
export interface RawMergeState {
  readonly draft: boolean;
  readonly changedFiles: number;
  /** GraphQL `mergeStateStatus` (BEHIND, BLOCKED, CLEAN, DIRTY, DRAFT, HAS_HOOKS, UNKNOWN, UNSTABLE). */
  readonly mergeStateStatus: string;
  /** GraphQL `reviewDecision` (APPROVED, CHANGES_REQUESTED, REVIEW_REQUIRED), null without one. */
  readonly reviewDecision: string | null;
  /** Whether a review request created for a code owner is pending. */
  readonly codeOwnerRequested: boolean;
  readonly autoMergeReserved: boolean;
}

/** A comment as GitHub answers it, with its text (the watch keeps it for listed authors only). */
export interface RawComment {
  readonly id: number;
  readonly author: Account;
  readonly url: string;
  readonly body: string;
}

/** A pull request's review threads, reviews and conversation comments (ADR 0008 decision 7). */
export interface RawDiscussion {
  readonly threads: readonly {
    readonly id: string;
    readonly resolved: boolean;
    readonly path?: string;
    readonly line?: number;
    readonly comments: readonly RawComment[];
  }[];
  readonly reviews: readonly (RawComment & { readonly state: string })[];
  readonly comments: readonly RawComment[];
}

/** How many threads, comments per thread, reviews and conversation comments are read at most. */
export const DISCUSSION_PAGE = 100;

/** GitHub answers 403 when the App's installation lacks the permission an endpoint needs. */
export const missingPermission = (what: string, permission: string): string =>
  `${what}: GitHub refused; the GitHub App may need the ${permission} permission`;

/** Calls GitHub's API for the Organization's code repository. */
export interface GitHubRepositoryApi {
  /** A token that may only read pull requests and checks (WATCH_PERMISSIONS). */
  issueWatchToken(): Promise<Result<string, string>>;
  pullRequestState(token: string, number: number): Promise<Result<PullRequestState, string>>;
  /**
   * With `workflows`, the token may also change workflow files (GitHub refuses a push that adds or
   * changes .github/workflows without it). Asked for only for such pushes, so an installation
   * without that permission still publishes everything else.
   */
  issueToken(options?: { readonly workflows: boolean }): Promise<Result<string, string>>;
  /** A token that may only read the repository's contents (READ_PERMISSIONS), to clone and fetch. */
  issueReadToken(): Promise<Result<string, string>>;
  findOpenPullRequest(
    token: string,
    branch: string,
  ): Promise<Result<OpenPullRequest | undefined, string>>;
  createPullRequest(
    token: string,
    request: {
      readonly title: string;
      readonly body: string;
      readonly head: string;
      readonly base: string;
      readonly draft: boolean;
    },
  ): Promise<Result<PullRequest, string>>;
  updatePullRequest(
    token: string,
    number: number,
    update: { readonly title: string; readonly body: string },
  ): Promise<Result<PullRequest, string>>;
  checkRunAnnotations(
    token: string,
    checkRunId: number,
    max: number,
  ): Promise<Result<readonly CheckAnnotation[], string>>;
  enableAutoMerge(
    token: string,
    pullRequest: Pick<PullRequest, "nodeId">,
  ): Promise<Result<void, string>>;
  /**
   * Whether the repository allows auto-merge (REST `allow_auto_merge`, ADR 0009). GitHub's REST
   * reference ("Get a repository") says the merge-related settings are shown only to a caller with
   * contents read and write, so this takes a token from `issueToken` (Contents: write). An answer
   * without the field is an error naming that permission, never "not allowed". NOTE: unverified
   * that an installation token without Contents: write gets the answer without the field (read in
   * the reference, not observed). Check: issue a watch token in the box and GET the repository.
   */
  autoMergeAllowed(token: string): Promise<Result<boolean, string>>;
  /** GitHub's merge state of the pull request (draft, changed files, merge state, review). */
  pullRequestMergeState(token: string, number: number): Promise<Result<RawMergeState, string>>;
  /** Merges the pull request with a merge commit, only while its head is `sha` (`contents: write`). */
  mergePullRequest(token: string, number: number, sha: string): Promise<Result<void, string>>;
  /** Closes the pull request without merging it (`pull_requests: write`). */
  closePullRequest(token: string, number: number): Promise<Result<void, string>>;
  checkRuns(token: string, commit: string): Promise<Result<readonly CheckRun[], string>>;
  /** The last `maxChars` characters of an Actions job's log. */
  jobLogTail(token: string, jobId: number, maxChars: number): Promise<Result<string, string>>;
  /**
   * The first DISCUSSION_PAGE review threads (with their first DISCUSSION_PAGE comments), reviews
   * and conversation comments of the pull request.
   */
  pullRequestDiscussion(token: string, number: number): Promise<Result<RawDiscussion, string>>;
  /** Whether the account may write to the repository (GitHub's permission admin or write). */
  writeAccessOf(token: string, login: string): Promise<Result<"write" | "no-write", string>>;
  /** The pull request a review thread is on; undefined when the id is no review thread. */
  reviewThreadPullRequest(
    token: string,
    threadId: string,
  ): Promise<Result<number | undefined, string>>;
  /** Replies in the thread; answers the reply and the authors of all the thread's comments. */
  replyInThread(
    token: string,
    threadId: string,
    body: string,
  ): Promise<
    Result<
      {
        readonly id: number;
        readonly url: string;
        readonly author: Account;
        readonly threadAuthors: readonly Account[];
      },
      string
    >
  >;
  resolveThread(token: string, threadId: string): Promise<Result<void, string>>;
  addConversationComment(
    token: string,
    number: number,
    body: string,
  ): Promise<Result<{ readonly id: number; readonly url: string }, string>>;
}

const REQUEST_TIMEOUT_MS = 30_000;
const MESSAGE_MAX = 300;

const base64url = (data: string | Buffer): string => Buffer.from(data).toString("base64url");

/** A JSON Web Token that identifies the App for 9 minutes (GitHub allows at most 10). */
const appJwt = (appId: string, privateKey: string, nowSeconds: number): string => {
  const header = base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const payload = base64url(
    JSON.stringify({ iat: nowSeconds - 60, exp: nowSeconds + 540, iss: appId }),
  );
  const signature = sign("sha256", Buffer.from(`${header}.${payload}`), privateKey);
  return `${header}.${payload}.${base64url(signature)}`;
};

const pullRequestShape = z.object({
  number: z.int().positive(),
  html_url: z.string(),
  node_id: z.string(),
});
const openPullRequestShape = pullRequestShape.extend({
  title: z.string().optional(),
  body: z.string().nullable().optional(),
});
const toPullRequest = (raw: z.infer<typeof pullRequestShape>): PullRequest => ({
  number: raw.number,
  url: raw.html_url,
  nodeId: raw.node_id,
});
const annotationsShape = z.array(
  z.object({
    path: z.string(),
    start_line: z.int().nullable().optional(),
    annotation_level: z.string().nullable().optional(),
    message: z.string().nullable().optional(),
    title: z.string().nullable().optional(),
  }),
);
const outputShape = z.object({
  title: z.string().nullable().optional(),
  summary: z.string().nullable().optional(),
  text: z.string().nullable().optional(),
  annotations_count: z.int().optional(),
});
const toOutput = (raw: z.infer<typeof outputShape>): CheckRunOutput => ({
  ...(raw.title ? { title: raw.title } : {}),
  ...(raw.summary ? { summary: raw.summary } : {}),
  ...(raw.text ? { text: raw.text } : {}),
  annotationsCount: raw.annotations_count ?? 0,
});

const checkRunsShape = z.object({
  check_runs: z.array(
    z.object({
      id: z.int(),
      name: z.string(),
      status: z.string(),
      conclusion: z.string().nullable(),
      output: outputShape.nullable().optional(),
      app: z.object({ slug: z.string() }).nullable().optional(),
    }),
  ),
});
const errorShape = z.object({ message: z.string() });

/** An author as GraphQL answers it; a deleted account answers null (GitHub shows it as ghost). */
const authorShape = z
  .object({
    __typename: z.string().optional(),
    login: z.string(),
    databaseId: z.int().nullable().optional(),
  })
  .nullable();
/**
 * The login as REST and the GitHub website write it. GraphQL answers a bot's login without the
 * `[bot]` the configured author list holds (`<name>[bot]`), so it is added for a Bot.
 * NOTE: unverified on github.com (read from the gh CLI's source, which adds it the same way).
 * To check: read a bot's review comment with this query and compare the login with REST's.
 */
const loginOf = (raw: NonNullable<z.infer<typeof authorShape>>): string =>
  raw.__typename === "Bot" && !raw.login.endsWith("[bot]") ? `${raw.login}[bot]` : raw.login;
const toAccount = (raw: z.infer<typeof authorShape>): Account =>
  raw === null
    ? { login: "ghost" }
    : { login: loginOf(raw), ...(raw.databaseId == null ? {} : { id: raw.databaseId }) };
const commentNodeShape = z.object({
  databaseId: z.int(),
  url: z.string(),
  body: z.string(),
  author: authorShape,
});
const toRawComment = (raw: z.infer<typeof commentNodeShape>): RawComment => ({
  id: raw.databaseId,
  author: toAccount(raw.author),
  url: raw.url,
  body: raw.body,
});
const AUTHOR_FIELDS =
  "author { __typename login ... on User { databaseId } ... on Bot { databaseId } }";
const COMMENT_FIELDS = `databaseId url body ${AUTHOR_FIELDS}`;
const PAGE = String(DISCUSSION_PAGE);
const DISCUSSION_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      reviewThreads(first: ${PAGE}) {
        nodes { id isResolved path line comments(first: ${PAGE}) { nodes { ${COMMENT_FIELDS} } } }
      }
      reviews(first: ${PAGE}) { nodes { state ${COMMENT_FIELDS} } }
      comments(first: ${PAGE}) { nodes { ${COMMENT_FIELDS} } }
    }
  }
}`;
const discussionShape = z.object({
  repository: z.object({
    pullRequest: z.object({
      reviewThreads: z.object({
        nodes: z.array(
          z.object({
            id: z.string(),
            isResolved: z.boolean(),
            path: z.string().nullable().optional(),
            line: z.int().nullable().optional(),
            comments: z.object({ nodes: z.array(commentNodeShape) }),
          }),
        ),
      }),
      reviews: z.object({ nodes: z.array(commentNodeShape.extend({ state: z.string() })) }),
      comments: z.object({ nodes: z.array(commentNodeShape) }),
    }),
  }),
});
const MERGE_STATE_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      isDraft changedFiles mergeStateStatus reviewDecision
      autoMergeRequest { enabledAt }
      reviewRequests(first: ${PAGE}) { nodes { asCodeOwner } }
    }
  }
}`;
const mergeStateShape = z.object({
  repository: z.object({
    pullRequest: z.object({
      isDraft: z.boolean(),
      changedFiles: z.int().nonnegative(),
      mergeStateStatus: z.string(),
      reviewDecision: z.string().nullable(),
      autoMergeRequest: z.object({}).nullable(),
      reviewRequests: z.object({ nodes: z.array(z.object({ asCodeOwner: z.boolean() })) }),
    }),
  }),
});
const REPLY_MUTATION = `mutation($id: ID!, $body: String!) {
  addPullRequestReviewThreadReply(input: {pullRequestReviewThreadId: $id, body: $body}) {
    comment { databaseId url ${AUTHOR_FIELDS} }
  }
}`;
const THREAD_QUERY = `query($id: ID!) {
  node(id: $id) {
    ... on PullRequestReviewThread {
      pullRequest { number }
      comments(first: ${PAGE}) { nodes { ${AUTHOR_FIELDS} } }
    }
  }
}`;
const threadShape = z.object({
  node: z
    .object({
      pullRequest: z.object({ number: z.int() }).optional(),
      comments: z.object({ nodes: z.array(z.object({ author: authorShape })) }).optional(),
    })
    .nullable(),
});

/** GitHub's error message in a failed answer's body, or "" when there is none. */
const errorMessageOf = (text: string): string => {
  try {
    const parsed = errorShape.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data.message : "";
  } catch {
    return "";
  }
};

/**
 * The last `maxBytes` bytes of a body, read as a stream so a large job log never sits whole in
 * memory. A character cut at the start decodes as a replacement character, outside the tail.
 */
const streamTail = async (response: Response, maxBytes: number): Promise<Buffer> => {
  let kept = Buffer.alloc(0);
  if (response.body === null) return kept;
  for await (const chunk of response.body) {
    const joined = Buffer.concat([kept, chunk]);
    kept = joined.subarray(Math.max(0, joined.length - maxBytes));
  }
  return kept;
};

/** The GraphQL endpoint next to a REST root (github.com, or GitHub Enterprise's /api/v3). */
const graphqlUrl = (apiUrl: string): string =>
  apiUrl.endsWith("/api/v3") ? `${apiUrl.slice(0, -"/v3".length)}/graphql` : `${apiUrl}/graphql`;

export const gitHubRepositoryApi = (
  settings: GitHubAppSettings,
  fetchImpl: typeof fetch = fetch,
  nowSeconds: () => number = () => Math.floor(Date.now() / 1000),
): GitHubRepositoryApi => {
  const repoPath = `/repos/${encodeURIComponent(settings.owner)}/${encodeURIComponent(settings.repository)}`;

  /** Sends one request; never lets a network failure or an error status escape as an exception. */
  const send = async (
    what: string,
    url: string,
    init: { method: string; authorization: string; body?: unknown },
  ): Promise<Result<Response, string>> => {
    let response: Response;
    try {
      response = await fetchImpl(url, {
        method: init.method,
        headers: {
          accept: "application/vnd.github+json",
          "x-github-api-version": "2022-11-28",
          "user-agent": "ai-organization",
          authorization: init.authorization,
          ...(init.body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (cause) {
      return err(`${what}: ${cause instanceof Error ? cause.message : String(cause)}`);
    }
    if (response.ok) return ok(response);
    const text = await response.text().catch(() => "");
    const message = errorMessageOf(text);
    return err(`${what}: HTTP ${String(response.status)} ${message.slice(0, MESSAGE_MAX)}`.trim());
  };

  const json = async <T>(
    what: string,
    shape: z.ZodType<T>,
    url: string,
    init: { method: string; authorization: string; body?: unknown },
  ): Promise<Result<T, string>> => {
    const sent = await send(what, url, init);
    if (!sent.ok) return sent;
    let raw: unknown;
    try {
      raw = await sent.value.json();
    } catch {
      return err(`${what}: the answer is not JSON`);
    }
    const parsed = shape.safeParse(raw);
    return parsed.success ? ok(parsed.data) : err(`${what}: the answer has an unexpected shape`);
  };

  const bearer = (token: string) => `Bearer ${token}`;

  /** A GraphQL call: its `data` in the shape, or GitHub's first error. */
  const graphql = async <T>(
    what: string,
    token: string,
    shape: z.ZodType<T>,
    query: string,
    variables: Readonly<Record<string, unknown>>,
  ): Promise<Result<T, string>> => {
    const answered = await json(
      what,
      z.object({ data: z.unknown().optional(), errors: z.array(errorShape).optional() }),
      graphqlUrl(settings.apiUrl),
      { method: "POST", authorization: bearer(token), body: { query, variables } },
    );
    if (!answered.ok) return answered;
    const [first] = answered.value.errors ?? [];
    if (first !== undefined) return err(`${what}: ${first.message.slice(0, MESSAGE_MAX)}`);
    const parsed = shape.safeParse(answered.value.data);
    return parsed.success ? ok(parsed.data) : err(`${what}: the answer has an unexpected shape`);
  };

  /** The pull request a review thread is on and its comments' authors; undefined if no thread. */
  const threadOf = async (
    token: string,
    threadId: string,
  ): Promise<
    Result<
      { readonly pullRequest: number; readonly authors: readonly Account[] } | undefined,
      string
    >
  > => {
    const read = await graphql("reading the review thread", token, threadShape, THREAD_QUERY, {
      id: threadId,
    });
    if (!read.ok) return read;
    const { node } = read.value;
    if (node?.pullRequest === undefined || node.comments === undefined) return ok(undefined);
    return ok({
      pullRequest: node.pullRequest.number,
      authors: node.comments.nodes.map((comment) => toAccount(comment.author)),
    });
  };

  /** Issues an installation token for the configured repository only, with these permissions. */
  const issue = async (
    permissions: Readonly<Record<string, "read" | "write">>,
  ): Promise<Result<string, string>> => {
    let jwt: string;
    try {
      jwt = appJwt(settings.appId, await settings.privateKey(), nowSeconds());
    } catch (cause) {
      return err(
        `cannot sign as the GitHub App: ${cause instanceof Error ? cause.message : String(cause)}`,
      );
    }
    let installationId = settings.installationId;
    if (installationId === undefined) {
      const found = await json(
        "finding the App's installation",
        z.object({ id: z.int().positive() }),
        `${settings.apiUrl}${repoPath}/installation`,
        { method: "GET", authorization: bearer(jwt) },
      );
      if (!found.ok) return found;
      installationId = found.value.id;
    }
    const issued = await json(
      "issuing an installation token",
      z.object({ token: z.string().min(1) }),
      `${settings.apiUrl}/app/installations/${String(installationId)}/access_tokens`,
      {
        method: "POST",
        authorization: bearer(jwt),
        body: { repositories: [settings.repository], permissions },
      },
    );
    return issued.ok ? ok(issued.value.token) : issued;
  };

  return {
    issueToken: (options) =>
      issue(
        options?.workflows === true
          ? { ...TOKEN_PERMISSIONS, ...WORKFLOW_PERMISSIONS }
          : TOKEN_PERMISSIONS,
      ),

    issueReadToken: () => issue(READ_PERMISSIONS),

    issueWatchToken: () => issue(WATCH_PERMISSIONS),

    pullRequestState: async (token, number) => {
      const read = await json(
        "reading the pull request",
        z.object({
          state: z.enum(["open", "closed"]),
          merged: z.boolean(),
          head: z.object({ sha: z.string().regex(/^[0-9a-f]{40}$/) }),
          mergeable: z.boolean().nullable().optional(),
          node_id: z.string(),
        }),
        `${settings.apiUrl}${repoPath}/pulls/${String(number)}`,
        { method: "GET", authorization: bearer(token) },
      );
      return read.ok
        ? ok({
            state: read.value.state,
            merged: read.value.merged,
            head: read.value.head.sha,
            mergeable: read.value.mergeable ?? null,
            nodeId: read.value.node_id,
          })
        : read;
    },

    autoMergeAllowed: async (token) => {
      const what = "reading whether the repository allows auto-merge";
      const read = await json(
        what,
        z.object({ allow_auto_merge: z.boolean().optional() }),
        `${settings.apiUrl}${repoPath}`,
        { method: "GET", authorization: bearer(token) },
      );
      if (!read.ok)
        return read.error.includes("HTTP 403")
          ? err(missingPermission(what, "Contents: write"))
          : read;
      // GitHub leaves the merge settings out for a caller without Contents: write.
      const allowed = read.value.allow_auto_merge;
      return allowed === undefined ? err(missingPermission(what, "Contents: write")) : ok(allowed);
    },

    pullRequestMergeState: async (token, number) => {
      const what = "reading the pull request's merge state";
      const read = await graphql(what, token, mergeStateShape, MERGE_STATE_QUERY, {
        owner: settings.owner,
        name: settings.repository,
        number,
      });
      if (!read.ok)
        return read.error.includes("HTTP 403")
          ? err(missingPermission(what, "Pull requests: read"))
          : read;
      const pull = read.value.repository.pullRequest;
      return ok({
        draft: pull.isDraft,
        changedFiles: pull.changedFiles,
        mergeStateStatus: pull.mergeStateStatus,
        reviewDecision: pull.reviewDecision,
        codeOwnerRequested: pull.reviewRequests.nodes.some((request) => request.asCodeOwner),
        autoMergeReserved: pull.autoMergeRequest !== null,
      });
    },

    mergePullRequest: async (token, number, sha) => {
      const what = "merging the pull request";
      const merged = await send(
        what,
        `${settings.apiUrl}${repoPath}/pulls/${String(number)}/merge`,
        {
          method: "PUT",
          authorization: bearer(token),
          body: { sha, merge_method: "merge" },
        },
      );
      if (!merged.ok)
        return merged.error.includes("HTTP 403")
          ? err(missingPermission(what, "Contents: write"))
          : merged;
      await merged.value.body?.cancel();
      return ok(undefined);
    },

    closePullRequest: async (token, number) => {
      const what = "closing the pull request";
      const closed = await send(what, `${settings.apiUrl}${repoPath}/pulls/${String(number)}`, {
        method: "PATCH",
        authorization: bearer(token),
        body: { state: "closed" },
      });
      if (!closed.ok)
        return closed.error.includes("HTTP 403")
          ? err(missingPermission(what, "Pull requests: write"))
          : closed;
      await closed.value.body?.cancel();
      return ok(undefined);
    },

    findOpenPullRequest: async (token, branch) => {
      const head = encodeURIComponent(`${settings.owner}:${branch}`);
      const found = await json(
        "listing the branch's pull requests",
        z.array(openPullRequestShape),
        `${settings.apiUrl}${repoPath}/pulls?head=${head}&state=open&per_page=1`,
        { method: "GET", authorization: bearer(token) },
      );
      if (!found.ok) return found;
      const [first] = found.value;
      if (first === undefined) return ok(undefined);
      return ok({
        ...toPullRequest(first),
        ...(first.title === undefined ? {} : { title: first.title }),
        // GitHub answers null for an empty body.
        ...(first.body === undefined ? {} : { body: first.body ?? "" }),
      });
    },

    createPullRequest: async (token, request) => {
      const created = await json(
        "creating the pull request",
        pullRequestShape,
        `${settings.apiUrl}${repoPath}/pulls`,
        { method: "POST", authorization: bearer(token), body: request },
      );
      return created.ok ? ok(toPullRequest(created.value)) : created;
    },

    updatePullRequest: async (token, number, { title, body }) => {
      const updated = await json(
        "updating the pull request",
        pullRequestShape,
        `${settings.apiUrl}${repoPath}/pulls/${String(number)}`,
        { method: "PATCH", authorization: bearer(token), body: { title, body } },
      );
      return updated.ok ? ok(toPullRequest(updated.value)) : updated;
    },

    enableAutoMerge: async (token, pullRequest) => {
      const answered = await json(
        "enabling auto-merge",
        z.object({ errors: z.array(errorShape).optional() }),
        graphqlUrl(settings.apiUrl),
        {
          method: "POST",
          authorization: bearer(token),
          body: {
            query:
              "mutation($id: ID!) { enablePullRequestAutoMerge(input: {pullRequestId: $id, mergeMethod: MERGE}) { clientMutationId } }",
            variables: { id: pullRequest.nodeId },
          },
        },
      );
      if (!answered.ok) return answered;
      const [first] = answered.value.errors ?? [];
      return first === undefined
        ? ok(undefined)
        : err(`enabling auto-merge: ${first.message.slice(0, MESSAGE_MAX)}`);
    },

    checkRuns: async (token, commit) => {
      const listed = await json(
        "listing the commit's check runs",
        checkRunsShape,
        `${settings.apiUrl}${repoPath}/commits/${encodeURIComponent(commit)}/check-runs?per_page=100`,
        { method: "GET", authorization: bearer(token) },
      );
      if (!listed.ok) return listed;
      return ok(
        listed.value.check_runs.map((run) => ({
          id: run.id,
          name: run.name,
          status: run.status,
          conclusion: run.conclusion,
          app: run.app?.slug,
          ...(run.output ? { output: toOutput(run.output) } : {}),
        })),
      );
    },

    checkRunAnnotations: async (token, checkRunId, max) => {
      const listed = await json(
        "reading the check run's annotations",
        annotationsShape,
        `${settings.apiUrl}${repoPath}/check-runs/${String(checkRunId)}/annotations?per_page=${String(max)}`,
        { method: "GET", authorization: bearer(token) },
      );
      if (!listed.ok) return listed;
      return ok(
        listed.value.map((item) => ({
          path: item.path,
          ...(item.start_line == null ? {} : { line: item.start_line }),
          level: item.annotation_level ?? "notice",
          message: item.message ?? item.title ?? "",
        })),
      );
    },

    jobLogTail: async (token, jobId, maxChars) => {
      const what = "reading the job's log";
      // GitHub answers with a redirect to a signed URL of the log's storage. The redirect is
      // followed by hand, without the token, so the token never leaves the API's origin.
      const logsUrl = `${settings.apiUrl}${repoPath}/actions/jobs/${String(jobId)}/logs`;
      let response: Response;
      try {
        response = await fetchImpl(logsUrl, {
          headers: {
            accept: "application/vnd.github+json",
            "x-github-api-version": "2022-11-28",
            "user-agent": "ai-organization",
            authorization: bearer(token),
          },
          redirect: "manual",
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
        const location = response.headers.get("location");
        if (response.status >= 300 && response.status < 400 && location !== null) {
          await response.body?.cancel();
          response = await fetchImpl(new URL(location, logsUrl), {
            headers: { "user-agent": "ai-organization" },
            redirect: "error",
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
          });
        }
      } catch (cause) {
        return err(`${what}: ${cause instanceof Error ? cause.message : String(cause)}`);
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        return err(`${what}: HTTP ${String(response.status)}`);
      }
      const tail = await streamTail(response, maxChars * 4).catch(() => undefined);
      if (tail === undefined) return err(`${what}: the log could not be read`);
      return ok(tail.toString("utf8").slice(-maxChars));
    },

    pullRequestDiscussion: async (token, number) => {
      const what = "reading the pull request's comments";
      const read = await graphql(what, token, discussionShape, DISCUSSION_QUERY, {
        owner: settings.owner,
        name: settings.repository,
        number,
      });
      if (!read.ok)
        return read.error.includes("HTTP 403")
          ? err(missingPermission(what, "Pull requests: read"))
          : read;
      const pull = read.value.repository.pullRequest;
      return ok({
        threads: pull.reviewThreads.nodes.map((thread) => ({
          id: thread.id,
          resolved: thread.isResolved,
          ...(thread.path == null ? {} : { path: thread.path }),
          ...(thread.line == null ? {} : { line: thread.line }),
          comments: thread.comments.nodes.map(toRawComment),
        })),
        reviews: pull.reviews.nodes.map((review) => ({
          ...toRawComment(review),
          state: review.state,
        })),
        comments: pull.comments.nodes.map(toRawComment),
      });
    },

    writeAccessOf: async (token, login) => {
      const what = `reading the repository permission of ${login}`;
      const read = await json(
        what,
        z.object({ permission: z.string() }),
        `${settings.apiUrl}${repoPath}/collaborators/${encodeURIComponent(login)}/permission`,
        { method: "GET", authorization: bearer(token) },
      );
      if (!read.ok)
        return read.error.includes("HTTP 403")
          ? err(missingPermission(what, "Metadata: read"))
          : read;
      // GitHub answers maintain as write and triage as read in `permission`.
      const { permission } = read.value;
      return ok(permission === "admin" || permission === "write" ? "write" : "no-write");
    },

    reviewThreadPullRequest: async (token, threadId) => {
      const thread = await threadOf(token, threadId);
      return thread.ok ? ok(thread.value?.pullRequest) : thread;
    },

    replyInThread: async (token, threadId, body) => {
      const replied = await graphql(
        "replying in the review thread",
        token,
        z.object({
          addPullRequestReviewThreadReply: z.object({
            comment: z.object({ databaseId: z.int(), url: z.string(), author: authorShape }),
          }),
        }),
        REPLY_MUTATION,
        { id: threadId, body },
      );
      if (!replied.ok) return replied;
      const { comment } = replied.value.addPullRequestReviewThreadReply;
      const thread = await threadOf(token, threadId);
      if (!thread.ok) return thread;
      return ok({
        id: comment.databaseId,
        url: comment.url,
        author: toAccount(comment.author),
        threadAuthors: thread.value?.authors ?? [],
      });
    },

    resolveThread: async (token, threadId) => {
      const resolved = await graphql(
        "resolving the review thread",
        token,
        z.object({
          resolveReviewThread: z.object({ thread: z.object({ isResolved: z.boolean() }) }),
        }),
        "mutation($id: ID!) { resolveReviewThread(input: {threadId: $id}) { thread { isResolved } } }",
        { id: threadId },
      );
      if (!resolved.ok) return resolved;
      return resolved.value.resolveReviewThread.thread.isResolved
        ? ok(undefined)
        : err("resolving the review thread: GitHub left it unresolved");
    },

    addConversationComment: async (token, number, body) => {
      const added = await json(
        "commenting on the pull request",
        z.object({ id: z.int(), html_url: z.string() }),
        `${settings.apiUrl}${repoPath}/issues/${String(number)}/comments`,
        { method: "POST", authorization: bearer(token), body: { body } },
      );
      return added.ok ? ok({ id: added.value.id, url: added.value.html_url }) : added;
    },
  };
};
