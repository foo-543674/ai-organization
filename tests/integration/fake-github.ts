import { execFile } from "node:child_process";
import { generateKeyPairSync, verify, type KeyObject } from "node:crypto";
import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

// A stand-in for the GitHub API the server publishes through (ADR 0007), served from the test
// process. It checks the App's JWT and the installation token like GitHub would, and plays CI:
// a pushed commit whose README.md contains "BROKEN" fails the "gates" check, with a job log.
// A pull request whose head does not merge into main without conflicts is not mergeable, and
// one with auto-merge on is merged once its head passes and is mergeable (ADR 0008). Like a
// ruleset that requires conversation resolution, an unresolved review thread blocks the merge;
// a pull request opened with a seeded title starts with that discussion (ADR 0008 decision 7).
// A pull request opened with a title marked for code owners waits for their approval, which
// nobody gives; GraphQL's mergeStateStatus says what blocks a pull request (ADR 0008 decision 26).
// The repository allows auto-merge or not (REST `allow_auto_merge`); where it does not, GitHub
// refuses to reserve it (ADR 0009).

export const FAKE_REPOSITORY = "octo/fixture";
/** The account the App's replies are written as. */
export const FAKE_APP_LOGIN = "aiorg-fixture[bot]";
/** The authors the test configuration lists (publish.commentAuthors). */
export const FAKE_COMMENT_AUTHORS = [
  { login: "fixture-owner", id: 501 },
  { login: "fixture-review[bot]" },
] as const;
export const FAKE_APP_ID = "4242";
const INSTALLATION_ID = 77;
/** A made-up business term; the test list holds only this. */
export const FAKE_BUSINESS_TERM = "Zorblax Unit";
export const FAKE_TOKEN = "ghs_fake_installation_token_1234567890";

export interface FakeRequest {
  readonly method: string;
  readonly path: string;
  readonly authorization: string | undefined;
  readonly body: unknown;
}

/** A comment as the fake keeps it: its author is a login and, for an account, its id. */
export interface FakeComment {
  readonly login: string;
  readonly userId?: number;
  readonly body: string;
}

export interface FakeThread {
  readonly id: string;
  resolved: boolean;
  readonly path: string;
  readonly line: number;
  readonly comments: (FakeComment & { readonly id: number; readonly url: string })[];
}

/** What a pull request opened with a seeded title starts with. */
export interface FakeDiscussionSeed {
  readonly threads: readonly {
    readonly path: string;
    readonly line: number;
    readonly comment: FakeComment;
  }[];
  readonly comments: readonly FakeComment[];
}

export interface FakeGitHub {
  readonly url: string;
  readonly privateKeyPem: string;
  /** Every request, in order. */
  readonly requests: readonly FakeRequest[];
  /** A pull request opened later with this title starts with the discussion. */
  seedDiscussion(title: string, seed: FakeDiscussionSeed): void;
  /** The repository permission GitHub answers for a login (read when not set). */
  setPermission(login: string, permission: "admin" | "write" | "read"): void;
  /** The review threads of a pull request, as they are now. */
  threadsOf(number: number): readonly FakeThread[];
  /** The conversation comments of a pull request, as they are now. */
  conversationOf(number: number): readonly (FakeComment & { readonly id: number })[];
  /**
   * Opens a pull request as someone would on GitHub, outside the server (as the executors of
   * before ADR 0008 did, with nothing recorded): returns its number.
   */
  openPullRequest(pull: { readonly head: string; readonly autoMerge: boolean }): number;
  /** A pull request opened later with this title waits for a code owner's approval. */
  requireCodeOwnerReview(title: string): void;
  /** GraphQL's mergeStateStatus of the pull request now; undefined if there is no such one. */
  mergeStatusOf(number: number): Promise<string | undefined>;
  /** Changes whether the repository allows auto-merge, as its admin would in its settings. */
  allowAutoMerge(allowed: boolean): void;
  /** Merges the pull request as a process outside the server would; false if it is not open. */
  mergePullRequest(number: number): boolean;
  /** Whether the pull request was closed without being merged. */
  closedUnmerged(number: number): boolean;
  close(): Promise<void>;
}

/** Whether a JWT is RS256-signed by the key and issued for the fake App. */
const validJwt = (jwt: string, publicKey: KeyObject): boolean => {
  const [header, payload, signature] = jwt.split(".");
  if (header === undefined || payload === undefined || signature === undefined) return false;
  const signed = verify(
    "sha256",
    Buffer.from(`${header}.${payload}`),
    publicKey,
    Buffer.from(signature, "base64url"),
  );
  if (!signed) return false;
  const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as {
    iss?: unknown;
  };
  return claims.iss === FAKE_APP_ID;
};

const gitOutput = (upstream: string, args: readonly string[]): Promise<string> =>
  new Promise((done) => {
    execFile(
      "git",
      ["--git-dir", `${upstream}/.git`, ...args],
      {
        env: {
          PATH: process.env["PATH"],
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: "/dev/null",
        },
      },
      (error, stdout) => {
        done(error === null ? stdout : "");
      },
    );
  });

const readmeAt = (upstream: string, commit: string): Promise<string> =>
  gitOutput(upstream, ["show", `${commit}:README.md`]);

/** Whether the commit merges into main without conflicts (GitHub's `mergeable`). */
const mergesCleanly = (upstream: string, commit: string): Promise<boolean> =>
  new Promise((done) => {
    execFile(
      "git",
      ["--git-dir", `${upstream}/.git`, "merge-tree", "--write-tree", "main", commit],
      {
        env: {
          PATH: process.env["PATH"],
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: "/dev/null",
        },
      },
      (error) => {
        done(error === null);
      },
    );
  });

/** The commit the upstream's branch points at, or "" if there is no such branch. */
const branchHead = async (upstream: string, branch: string): Promise<string> =>
  (await gitOutput(upstream, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`])).trim();

const readBody = async (req: IncomingMessage): Promise<unknown> => {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const text = Buffer.concat(chunks).toString("utf8");
  return text === "" ? undefined : (JSON.parse(text) as unknown);
};

export const startFakeGitHub = async (
  upstream: string,
  options: { readonly autoMergeAllowed: boolean } = { autoMergeAllowed: true },
): Promise<FakeGitHub> => {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  let autoMergeAllowed = options.autoMergeAllowed;
  const requests: FakeRequest[] = [];
  const pulls: {
    number: number;
    head: string;
    title: string;
    body: string;
    draft: boolean;
    autoMerge: boolean;
    merged: boolean;
    closed: boolean;
    codeOwnerReview: boolean;
  }[] = [];
  const codeOwnerTitles = new Set<string>();
  const logs = new Map<number, string>();
  let nextJob = 1000;
  let url = "";
  const repo = `/repos/${FAKE_REPOSITORY}`;
  const seeds = new Map<string, FakeDiscussionSeed>();
  const permissions = new Map<string, string>();
  const threads = new Map<number, FakeThread[]>();
  const conversations = new Map<number, (FakeComment & { id: number; url: string })[]>();
  let nextComment = 5000;
  let nextThread = 1;

  /** An author as GraphQL answers it: a bot's login without the `[bot]` REST writes. */
  const authorOf = ({ login, userId }: FakeComment) => ({
    ...(login.endsWith("[bot]")
      ? { __typename: "Bot", login: login.slice(0, -"[bot]".length) }
      : { __typename: "User", login }),
    ...(userId === undefined ? {} : { databaseId: userId }),
  });
  const commentNode = (comment: FakeComment & { id: number; url: string }) => ({
    databaseId: comment.id,
    url: comment.url,
    body: comment.body,
    author: authorOf(comment),
  });
  /** Starts a pull request's discussion from the seed registered for its title. */
  const seedFor = (number: number, title: string) => {
    const seed = seeds.get(title);
    if (seed === undefined) return;
    const place = `${url}/pull/${String(number)}`;
    threads.set(
      number,
      seed.threads.map(({ path, line, comment }) => {
        const id = (nextComment += 1);
        return {
          id: `PRRT_fake${String((nextThread += 1))}`,
          resolved: false,
          path,
          line,
          comments: [{ ...comment, id, url: `${place}#discussion_r${String(id)}` }],
        };
      }),
    );
    conversations.set(
      number,
      seed.comments.map((comment) => {
        const id = (nextComment += 1);
        return { ...comment, id, url: `${place}#issuecomment-${String(id)}` };
      }),
    );
  };
  const threadById = (id: string) => {
    for (const [number, list] of threads) {
      const thread = list.find((item) => item.id === id);
      if (thread !== undefined) return { number, thread };
    }
    return undefined;
  };

  /** The GraphQL calls the server makes, told apart by the operation they name. */
  const answerGraphql = async (body: unknown) => {
    const { query, variables } = body as { query: string; variables: Record<string, unknown> };
    if (query.includes("mergeStateStatus")) {
      const pull = pulls.find((item) => item.number === Number(variables["number"]));
      if (pull === undefined) return { data: { repository: { pullRequest: null } } };
      const merge = await mergeStateOf(pull);
      return {
        data: {
          repository: {
            pullRequest: {
              isDraft: pull.draft,
              changedFiles: merge.changedFiles,
              mergeStateStatus: merge.status,
              reviewDecision: pull.codeOwnerReview ? "REVIEW_REQUIRED" : null,
              autoMergeRequest: pull.autoMerge ? { enabledAt: "2026-12-19T00:00:00Z" } : null,
              reviewRequests: { nodes: pull.codeOwnerReview ? [{ asCodeOwner: true }] : [] },
            },
          },
        },
      };
    }
    if (query.includes("enablePullRequestAutoMerge")) {
      if (!autoMergeAllowed)
        return {
          data: { enablePullRequestAutoMerge: null },
          errors: [{ message: "Auto merge is not allowed for this repository" }],
        };
      const pull = pulls.find((item) => pullResponse(item).node_id === variables["id"]);
      if (pull !== undefined) pull.autoMerge = true;
      return { data: { enablePullRequestAutoMerge: { clientMutationId: null } } };
    }
    if (query.includes("reviewThreads(")) {
      const number = Number(variables["number"]);
      return {
        data: {
          repository: {
            pullRequest: {
              reviewThreads: {
                nodes: (threads.get(number) ?? []).map((thread) => ({
                  id: thread.id,
                  isResolved: thread.resolved,
                  path: thread.path,
                  line: thread.line,
                  comments: { nodes: thread.comments.map(commentNode) },
                })),
              },
              reviews: { nodes: [] },
              comments: { nodes: (conversations.get(number) ?? []).map(commentNode) },
            },
          },
        },
      };
    }
    const found = threadById(String(variables["id"]));
    if (found === undefined) return { data: { node: null } };
    if (query.includes("addPullRequestReviewThreadReply")) {
      const id = (nextComment += 1);
      const comment = {
        login: FAKE_APP_LOGIN,
        userId: 999,
        body: String(variables["body"]),
        id,
        url: `${url}/pull/${String(found.number)}#discussion_r${String(id)}`,
      };
      found.thread.comments.push(comment);
      return { data: { addPullRequestReviewThreadReply: { comment: commentNode(comment) } } };
    }
    if (query.includes("resolveReviewThread")) {
      found.thread.resolved = true;
      return { data: { resolveReviewThread: { thread: { isResolved: true } } } };
    }
    return {
      data: {
        node: {
          pullRequest: { number: found.number },
          comments: {
            nodes: found.thread.comments.map((comment) => ({ author: authorOf(comment) })),
          },
        },
      },
    };
  };

  /** Answers with JSON. Returns true so a handler can `return send(...)`. */
  const send = (res: ServerResponse, status: number, body: unknown): true => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
    return true;
  };

  const pullResponse = ({ number }: { number: number }) => ({
    number,
    html_url: `${url}/pull/${String(number)}`,
    node_id: `PR_${String(number)}`,
  });

  /**
   * How the fake CI judges a commit: "gates" fails if its README contains BROKEN, "acceptance"
   * fails if an open pull request whose head is this commit has TODO in its description.
   */
  const verdictOf = async (commit: string) => {
    const broken = (await readmeAt(upstream, commit)).includes("BROKEN");
    const heads = await Promise.all(
      pulls.map(async (pull) => ({ pull, sha: await branchHead(upstream, pull.head) })),
    );
    const incomplete = heads.some(
      ({ pull, sha }) => !pull.merged && sha === commit && pull.body.includes("TODO"),
    );
    return { broken, incomplete };
  };

  /**
   * What GitHub would say of the pull request's merge: its head, the files it changes against
   * main (the three-dot diff), and mergeStateStatus. Only an open pull request is asked about.
   */
  const mergeStateOf = async (pull: (typeof pulls)[number]) => {
    const sha = await branchHead(upstream, pull.head);
    if (sha === "") return { sha, changedFiles: 0, status: "UNKNOWN" };
    const changed = await gitOutput(upstream, ["diff", "--name-only", `main...${sha}`]);
    const changedFiles = changed.split("\n").filter((line) => line !== "").length;
    if (pull.draft) return { sha, changedFiles, status: "DRAFT" };
    if (!(await mergesCleanly(upstream, sha))) return { sha, changedFiles, status: "DIRTY" };
    const verdict = await verdictOf(sha);
    const unresolved = (threads.get(pull.number) ?? []).some((thread) => !thread.resolved);
    const blocked = verdict.broken || verdict.incomplete || unresolved || pull.codeOwnerReview;
    return { sha, changedFiles, status: blocked ? "BLOCKED" : "CLEAN" };
  };
  const pullAt = (pathname: string) =>
    pulls.find((item) => pathname === `${repo}/pulls/${String(item.number)}`);

  const answer = async (req: IncomingMessage, res: ServerResponse) => {
    const target = new URL(req.url ?? "/", "http://fake");
    const authorization = req.headers.authorization;
    const body = await readBody(req);
    const method = req.method ?? "GET";
    requests.push({ method, path: target.pathname + target.search, authorization, body });
    const jwt = authorization?.startsWith("Bearer ") === true ? authorization.slice(7) : "";
    const byApp = validJwt(jwt, publicKey);
    const byToken = authorization === `Bearer ${FAKE_TOKEN}`;

    if (method === "GET" && target.pathname === `${repo}/installation`) {
      if (!byApp) return send(res, 401, { message: "A JSON web token could not be decoded" });
      return send(res, 200, { id: INSTALLATION_ID });
    }
    if (
      method === "POST" &&
      target.pathname === `/app/installations/${String(INSTALLATION_ID)}/access_tokens`
    ) {
      if (!byApp) return send(res, 401, { message: "A JSON web token could not be decoded" });
      return send(res, 201, { token: FAKE_TOKEN, expires_at: "2099-01-01T00:00:00Z" });
    }
    // The job log's storage: no credential is needed (or allowed) there.
    const stored = /^\/storage\/logs\/(\d+)$/.exec(target.pathname);
    if (method === "GET" && stored?.[1] !== undefined) {
      if (authorization !== undefined) return send(res, 400, { message: "unexpected credential" });
      res.writeHead(200, { "content-type": "text/plain" });
      res.end(logs.get(Number(stored[1])) ?? "");
      return true;
    }
    if (!byToken) return send(res, 401, { message: "Bad credentials" });

    // The repository, with its merge settings (GitHub shows them to a token that may write
    // contents; the fake has one token for all).
    if (method === "GET" && target.pathname === repo)
      return send(res, 200, {
        full_name: FAKE_REPOSITORY,
        allow_auto_merge: autoMergeAllowed,
      });

    if (method === "GET" && target.pathname === `${repo}/pulls`) {
      const head = target.searchParams.get("head") ?? "";
      const open = pulls.filter(
        (pull) =>
          !pull.merged &&
          !pull.closed &&
          `${FAKE_REPOSITORY.split("/")[0] ?? ""}:${pull.head}` === head,
      );
      const listed = open.map((pull) => ({
        ...pullResponse(pull),
        title: pull.title,
        body: pull.body,
      }));
      return send(res, 200, listed);
    }
    if (method === "POST" && target.pathname === `${repo}/pulls`) {
      const {
        head,
        title,
        body: description,
        draft,
      } = body as {
        head: string;
        title: string;
        body: string;
        draft?: boolean;
      };
      const pull = {
        number: pulls.length + 1,
        head,
        title,
        body: description,
        draft: draft === true,
        autoMerge: false,
        merged: false,
        closed: false,
        codeOwnerReview: codeOwnerTitles.has(title),
      };
      pulls.push(pull);
      seedFor(pull.number, title);
      return send(res, 201, pullResponse(pull));
    }
    const merging = /^(.*)\/merge$/.exec(target.pathname);
    if (method === "PUT" && merging?.[1] !== undefined) {
      const pull = pullAt(merging[1]);
      if (pull === undefined) return send(res, 404, { message: "Not Found" });
      if (pull.merged || pull.closed)
        return send(res, 405, { message: "Pull Request is not mergeable" });
      const merge = await mergeStateOf(pull);
      const { sha } = body as { sha?: string };
      if (sha !== merge.sha) return send(res, 409, { message: "Head branch was modified" });
      if (merge.status !== "CLEAN")
        return send(res, 405, { message: "Pull Request is not mergeable" });
      pull.merged = true;
      return send(res, 200, { merged: true, message: "Pull Request successfully merged" });
    }
    if (method === "PATCH" && target.pathname.startsWith(`${repo}/pulls/`)) {
      const pull = pullAt(target.pathname);
      if (pull === undefined) return send(res, 404, { message: "Not Found" });
      const update = body as { title?: string; body?: string; state?: string };
      if (update.state === "closed") pull.closed = !pull.merged;
      if (update.title !== undefined) pull.title = update.title;
      if (update.body !== undefined) pull.body = update.body;
      return send(res, 200, pullResponse(pull));
    }
    if (method === "GET" && target.pathname.startsWith(`${repo}/pulls/`)) {
      // Reading a pull request merges it first if auto-merge is on and nothing blocks it, like
      // GitHub would have done meanwhile (ADR 0008).
      const pull = pullAt(target.pathname);
      if (pull === undefined) return send(res, 404, { message: "Not Found" });
      const open = !pull.merged && !pull.closed;
      const merge = await mergeStateOf(pull);
      if (open && pull.autoMerge && merge.status === "CLEAN") pull.merged = true;
      const done = pull.merged || pull.closed;
      return send(res, 200, {
        ...pullResponse(pull),
        state: done ? "closed" : "open",
        merged: pull.merged,
        mergeable: done ? null : merge.status !== "DIRTY" && merge.sha !== "",
        head: { ref: pull.head, sha: merge.sha },
      });
    }
    if (method === "POST" && target.pathname === "/graphql") {
      return send(res, 200, await answerGraphql(body));
    }
    const permission = /^\/repos\/[^/]+\/[^/]+\/collaborators\/([^/]+)\/permission$/.exec(
      target.pathname,
    );
    if (method === "GET" && permission?.[1] !== undefined) {
      const login = decodeURIComponent(permission[1]);
      return send(res, 200, { permission: permissions.get(login.toLowerCase()) ?? "read" });
    }
    const issueComments = /^\/repos\/[^/]+\/[^/]+\/issues\/(\d+)\/comments$/.exec(target.pathname);
    if (method === "POST" && issueComments?.[1] !== undefined) {
      const number = Number(issueComments[1]);
      const id = (nextComment += 1);
      const comment = {
        login: FAKE_APP_LOGIN,
        userId: 999,
        body: (body as { body: string }).body,
        id,
        url: `${url}/pull/${String(number)}#issuecomment-${String(id)}`,
      };
      conversations.set(number, [...(conversations.get(number) ?? []), comment]);
      return send(res, 201, { id, html_url: comment.url });
    }
    const checks = /^\/repos\/[^/]+\/[^/]+\/commits\/([0-9a-f]{40})\/check-runs$/.exec(
      target.pathname,
    );
    if (method === "GET" && checks?.[1] !== undefined) {
      const { broken, incomplete } = await verdictOf(checks[1]);
      const id = (nextJob += 1);
      if (broken) logs.set(id, "step: check the README\nerror: README.md contains BROKEN\n");
      return send(res, 200, {
        total_count: 2,
        check_runs: [
          {
            id,
            name: "gates",
            status: "completed",
            conclusion: broken ? "failure" : "success",
            app: { slug: "github-actions" },
          },
          {
            id: (nextJob += 1),
            name: "acceptance",
            status: "completed",
            conclusion: incomplete ? "failure" : "success",
            app: { slug: "acceptance-checker" },
            output: incomplete
              ? {
                  title: "Pull request description incomplete",
                  summary: "The Summary section is empty.\nFill it in from the template.",
                  text: null,
                  annotations_count: 1,
                }
              : { title: null, summary: null, text: null, annotations_count: 0 },
          },
        ],
      });
    }
    const annotations = /^\/repos\/[^/]+\/[^/]+\/check-runs\/\d+\/annotations$/;
    if (method === "GET" && annotations.test(target.pathname)) {
      return send(res, 200, [
        {
          path: ".github/pull_request_template.md",
          start_line: 3,
          annotation_level: "failure",
          message: "Summary is empty",
        },
      ]);
    }
    const jobLogs = /^\/repos\/[^/]+\/[^/]+\/actions\/jobs\/(\d+)\/logs$/.exec(target.pathname);
    if (method === "GET" && jobLogs?.[1] !== undefined) {
      if (!logs.has(Number(jobLogs[1]))) return send(res, 404, { message: "Not Found" });
      res.writeHead(302, { location: `${url}/storage/logs/${jobLogs[1]}` });
      res.end();
      return true;
    }
    return send(res, 404, { message: "Not Found" });
  };

  const server = createServer((req, res) => {
    answer(req, res).catch((error: unknown) => {
      send(res, 500, { message: String(error) });
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  url = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
  return {
    url,
    privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }),
    requests,
    seedDiscussion: (title, seed) => {
      seeds.set(title, seed);
    },
    setPermission: (login, level) => {
      permissions.set(login.toLowerCase(), level);
    },
    threadsOf: (number) => threads.get(number) ?? [],
    conversationOf: (number) => conversations.get(number) ?? [],
    openPullRequest: ({ head, autoMerge }) => {
      const number = pulls.length + 1;
      pulls.push({
        number,
        head,
        title: "Opened before ADR 0008",
        body: "Done.",
        draft: false,
        autoMerge,
        merged: false,
        closed: false,
        codeOwnerReview: false,
      });
      return number;
    },
    requireCodeOwnerReview: (title) => {
      codeOwnerTitles.add(title);
    },
    mergeStatusOf: async (number) => {
      const pull = pulls.find((item) => item.number === number);
      return pull === undefined ? undefined : (await mergeStateOf(pull)).status;
    },
    allowAutoMerge: (allowed) => {
      autoMergeAllowed = allowed;
    },
    mergePullRequest: (number) => {
      const pull = pulls.find((item) => item.number === number);
      if (pull === undefined || pull.merged || pull.closed) return false;
      pull.merged = true;
      return true;
    },
    closedUnmerged: (number) => pulls.find((item) => item.number === number)?.closed === true,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((done) => {
        server.close(() => {
          done();
        });
      });
    },
  };
};
