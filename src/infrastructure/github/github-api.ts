import { sign } from "node:crypto";
import { z } from "zod";
import type { PullRequestFeedback } from "../../domain/pull-request-feedback.js";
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
 * What a token for the server's watch of the tasks' pull requests may do: read pull requests and
 * checks, nothing else (ADR 0008 decision 3).
 */
export const WATCH_PERMISSIONS = { pull_requests: "read", checks: "read" } as const;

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
}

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
  enableAutoMerge(token: string, pullRequest: PullRequest): Promise<Result<void, string>>;
  checkRuns(token: string, commit: string): Promise<Result<readonly CheckRun[], string>>;
  /** The last `maxChars` characters of an Actions job's log. */
  jobLogTail(token: string, jobId: number, maxChars: number): Promise<Result<string, string>>;
  /**
   * The login of the App's bot account (`<slug>[bot]`, lower case), which writes the executor's
   * replies. Asked once and remembered.
   */
  appLogin(): Promise<Result<string, string>>;
  /**
   * The review threads, review bodies and comments of a pull request (ADR 0008 decision 11), at
   * most FEEDBACK_PAGE of each (the newest), with authors as lower-case logins. `self` marks
   * what the App's bot wrote.
   */
  pullRequestFeedback(
    token: string,
    number: number,
    self: string,
  ): Promise<Result<PullRequestFeedback, string>>;
  /** Replies in a review thread; answers the reply's URL. */
  replyToReviewThread(
    token: string,
    threadId: string,
    body: string,
  ): Promise<Result<string, string>>;
  resolveReviewThread(token: string, threadId: string): Promise<Result<void, string>>;
  /** Comments on a pull request's conversation; answers the comment's URL. */
  commentOnPullRequest(
    token: string,
    number: number,
    body: string,
  ): Promise<Result<string, string>>;
}

/** How many threads, comments in a thread, reviews and comments one reading of feedback gets. */
export const FEEDBACK_PAGE = 100;
export const FEEDBACK_THREAD_COMMENTS = 50;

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

/** A GraphQL answer: data, or errors (GitHub answers 200 with errors for a refused query). */
const graphqlShape = <T extends z.ZodType>(data: T) =>
  z.object({ data: data.nullable().optional(), errors: z.array(errorShape).optional() });

const authorShape = z.object({ __typename: z.string(), login: z.string() }).nullable();
const feedbackCommentShape = z.object({
  databaseId: z.int().nullable(),
  url: z.string(),
  body: z.string(),
  author: authorShape,
});
const feedbackShape = z.object({
  repository: z
    .object({
      pullRequest: z
        .object({
          reviewThreads: z.object({
            nodes: z.array(
              z.object({
                id: z.string(),
                isResolved: z.boolean(),
                path: z.string().nullable().optional(),
                line: z.int().nullable().optional(),
                comments: z.object({ nodes: z.array(feedbackCommentShape) }),
              }),
            ),
          }),
          reviews: z.object({ nodes: z.array(feedbackCommentShape) }),
          comments: z.object({ nodes: z.array(feedbackCommentShape) }),
        })
        .nullable(),
    })
    .nullable(),
});

/**
 * A login as the server compares it. GraphQL names an App's bot account without the `[bot]` the
 * REST API and the web show, so it is added back for bots (NOTE: unverified against github.com;
 * see ADR 0008 "引き受けること").
 */
const loginOf = (author: z.infer<typeof authorShape>): string | undefined => {
  if (author === null) return undefined;
  const login = author.login.toLowerCase();
  return author.__typename === "Bot" && !login.endsWith("[bot]") ? `${login}[bot]` : login;
};

const FEEDBACK_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      reviewThreads(last: ${String(FEEDBACK_PAGE)}) {
        nodes {
          id isResolved path line
          comments(last: ${String(FEEDBACK_THREAD_COMMENTS)}) { nodes { databaseId url body author { __typename login } } }
        }
      }
      reviews(last: ${String(FEEDBACK_PAGE)}) { nodes { databaseId url body author { __typename login } } }
      comments(last: ${String(FEEDBACK_PAGE)}) { nodes { databaseId url body author { __typename login } } }
    }
  }
}`;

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

  /** Sends one GraphQL request and answers its data, or its first error. */
  const graphql = async <T>(
    what: string,
    data: z.ZodType<T>,
    token: string,
    query: string,
    variables: Readonly<Record<string, unknown>>,
  ): Promise<Result<T, string>> => {
    const answered = await json(what, graphqlShape(data), graphqlUrl(settings.apiUrl), {
      method: "POST",
      authorization: bearer(token),
      body: { query, variables },
    });
    if (!answered.ok) return answered;
    const [first] = answered.value.errors ?? [];
    if (first !== undefined) return err(`${what}: ${first.message.slice(0, MESSAGE_MAX)}`);
    const value = answered.value.data;
    return value === undefined || value === null
      ? err(`${what}: the answer has no data`)
      : ok(value);
  };

  const signJwt = async (): Promise<Result<string, string>> => {
    try {
      return ok(appJwt(settings.appId, await settings.privateKey(), nowSeconds()));
    } catch (cause) {
      return err(
        `cannot sign as the GitHub App: ${cause instanceof Error ? cause.message : String(cause)}`,
      );
    }
  };
  let appLogin: string | undefined;

  /** Issues an installation token for the configured repository only, with these permissions. */
  const issue = async (
    permissions: Readonly<Record<string, "read" | "write">>,
  ): Promise<Result<string, string>> => {
    const signed = await signJwt();
    if (!signed.ok) return signed;
    const jwt = signed.value;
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
        }),
        `${settings.apiUrl}${repoPath}/pulls/${String(number)}`,
        { method: "GET", authorization: bearer(token) },
      );
      return read.ok
        ? ok({ state: read.value.state, merged: read.value.merged, head: read.value.head.sha })
        : read;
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

    appLogin: async () => {
      if (appLogin !== undefined) return ok(appLogin);
      const jwt = await signJwt();
      if (!jwt.ok) return jwt;
      const read = await json(
        "reading the App",
        z.object({ slug: z.string().min(1) }),
        `${settings.apiUrl}/app`,
        { method: "GET", authorization: bearer(jwt.value) },
      );
      if (!read.ok) return read;
      appLogin = `${read.value.slug.toLowerCase()}[bot]`;
      return ok(appLogin);
    },

    pullRequestFeedback: async (token, number, self) => {
      const read = await graphql(
        "reading the pull request's feedback",
        feedbackShape,
        token,
        FEEDBACK_QUERY,
        {
          owner: settings.owner,
          name: settings.repository,
          number,
        },
      );
      if (!read.ok) return read;
      const pull = read.value.repository?.pullRequest;
      if (pull === undefined || pull === null)
        return err("reading the pull request's feedback: no such pull request");
      const written = (raw: z.infer<typeof feedbackCommentShape>) => {
        const author = loginOf(raw.author);
        return { author, bySelf: author === self, url: raw.url, body: raw.body };
      };
      // A comment without a database id cannot be told from another: it is left out.
      const withId = (prefix: string) => (raw: z.infer<typeof feedbackCommentShape>) =>
        raw.databaseId === null
          ? []
          : [{ id: `${prefix}-${String(raw.databaseId)}`, ...written(raw) }];
      return ok({
        threads: pull.reviewThreads.nodes.map((thread) => ({
          id: thread.id,
          resolved: thread.isResolved,
          ...(thread.path === undefined || thread.path === null ? {} : { path: thread.path }),
          ...(thread.line === undefined || thread.line === null ? {} : { line: thread.line }),
          comments: thread.comments.nodes.map(written),
        })),
        comments: [
          ...pull.reviews.nodes.flatMap(withId("review")),
          ...pull.comments.nodes.flatMap(withId("comment")),
        ],
      });
    },

    replyToReviewThread: async (token, threadId, body) => {
      const replied = await graphql(
        "replying in the review thread",
        z.object({
          addPullRequestReviewThreadReply: z.object({ comment: z.object({ url: z.string() }) }),
        }),
        token,
        "mutation($thread: ID!, $body: String!) { addPullRequestReviewThreadReply(input: {pullRequestReviewThreadId: $thread, body: $body}) { comment { url } } }",
        { thread: threadId, body },
      );
      return replied.ok ? ok(replied.value.addPullRequestReviewThreadReply.comment.url) : replied;
    },

    resolveReviewThread: async (token, threadId) => {
      const resolved = await graphql(
        "resolving the review thread",
        z.object({
          resolveReviewThread: z.object({ thread: z.object({ isResolved: z.boolean() }) }),
        }),
        token,
        "mutation($thread: ID!) { resolveReviewThread(input: {threadId: $thread}) { thread { isResolved } } }",
        { thread: threadId },
      );
      return resolved.ok ? ok(undefined) : resolved;
    },

    commentOnPullRequest: async (token, number, body) => {
      const created = await json(
        "commenting on the pull request",
        z.object({ html_url: z.string() }),
        `${settings.apiUrl}${repoPath}/issues/${String(number)}/comments`,
        { method: "POST", authorization: bearer(token), body: { body } },
      );
      return created.ok ? ok(created.value.html_url) : created;
    },
  };
};
