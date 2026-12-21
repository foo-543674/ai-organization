import { generateKeyPairSync, verify } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  READ_PERMISSIONS,
  TOKEN_PERMISSIONS,
  WATCH_PERMISSIONS,
  WORKFLOW_PERMISSIONS,
  gitAuthorization,
  gitHubRepositoryApi,
} from "./github-api.js";

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const pem = privateKey.export({ type: "pkcs8", format: "pem" });

interface Seen {
  readonly url: string;
  readonly method: string;
  readonly headers: Headers;
  readonly body: unknown;
}

/** A fetch that records each request and answers from the given handler. */
const fakeFetch = (answer: (request: Seen) => Response) => {
  const seen: Seen[] = [];
  const fetchImpl = (input: string | URL | Request, init?: RequestInit) => {
    const request: Seen = {
      url: typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
      method: init?.method ?? "GET",
      headers: new Headers(init?.headers),
      body: typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : undefined,
    };
    seen.push(request);
    return Promise.resolve(answer(request));
  };
  return { seen, fetchImpl };
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const settings = {
  apiUrl: "https://api.example.test",
  appId: "12345",
  privateKey: () => Promise.resolve(pem),
  owner: "octo",
  repository: "repo",
};

describe("issueToken with workflows", () => {
  it("adds workflows write to the token's permissions only when asked", async () => {
    const { seen, fetchImpl } = fakeFetch((request) =>
      request.url.endsWith("/installation") ? json({ id: 77 }) : json({ token: "t" }, 201),
    );
    const api = gitHubRepositoryApi(settings, fetchImpl, () => 1_800_000_000);
    await api.issueToken({ workflows: true });
    await api.issueToken({ workflows: false });
    const issued = seen.filter((request) => request.url.endsWith("/access_tokens"));
    expect(issued.map((request) => request.body)).toEqual([
      { repositories: ["repo"], permissions: { ...TOKEN_PERMISSIONS, ...WORKFLOW_PERMISSIONS } },
      { repositories: ["repo"], permissions: TOKEN_PERMISSIONS },
    ]);
  });
});

describe("issueReadToken", () => {
  it("asks for a token that may only read the one repository's contents", async () => {
    const { seen, fetchImpl } = fakeFetch(() => json({ token: "ghs_read" }, 201));
    const api = gitHubRepositoryApi({ ...settings, installationId: 9 }, fetchImpl);
    expect(await api.issueReadToken()).toEqual({ ok: true, value: "ghs_read" });
    expect(seen.map((request) => request.body)).toEqual([
      { repositories: ["repo"], permissions: { contents: "read" } },
    ]);
    expect(READ_PERMISSIONS).toEqual({ contents: "read" });
  });

  it("reports GitHub's refusal without throwing", async () => {
    const refused = fakeFetch(() => json({ message: "Bad credentials" }, 401));
    const api = gitHubRepositoryApi({ ...settings, installationId: 9 }, refused.fetchImpl);
    expect(await api.issueReadToken()).toEqual({
      ok: false,
      error: "issuing an installation token: HTTP 401 Bad credentials",
    });
  });
});

describe("the watch's reading (ADR 0008)", () => {
  it("asks for a token that may only read pull requests, checks and metadata", async () => {
    const { seen, fetchImpl } = fakeFetch(() => json({ token: "ghs_watch" }, 201));
    const api = gitHubRepositoryApi({ ...settings, installationId: 9 }, fetchImpl);
    expect(await api.issueWatchToken()).toEqual({ ok: true, value: "ghs_watch" });
    const permissions = { pull_requests: "read", checks: "read", metadata: "read" };
    expect(seen.map((request) => request.body)).toEqual([{ repositories: ["repo"], permissions }]);
    expect(WATCH_PERMISSIONS).toEqual(permissions);
  });

  it("reads whether a pull request is open, merged, and its head commit", async () => {
    const head = "d".repeat(40);
    const { seen, fetchImpl } = fakeFetch(() =>
      json({
        number: 5,
        state: "closed",
        merged: true,
        node_id: "PR_5",
        head: { ref: "aiorg/t-1", sha: head },
      }),
    );
    const api = gitHubRepositoryApi(settings, fetchImpl);
    expect(await api.pullRequestState("tok", 5)).toEqual({
      ok: true,
      value: { state: "closed", merged: true, head, mergeable: null, nodeId: "PR_5" },
    });
    expect(seen[0]).toMatchObject({
      method: "GET",
      url: "https://api.example.test/repos/octo/repo/pulls/5",
    });
    expect(seen[0]?.headers.get("authorization")).toBe("Bearer tok");
  });

  it.each([
    [false, false],
    [true, true],
    [null, null],
  ] as const)(
    "reads GitHub's mergeable %s (a conflict with the base is false)",
    async (raw, read) => {
      const head = "d".repeat(40);
      const { fetchImpl } = fakeFetch(() =>
        json({
          number: 5,
          state: "open",
          merged: false,
          mergeable: raw,
          node_id: "PR_5",
          head: { sha: head },
        }),
      );
      expect(await gitHubRepositoryApi(settings, fetchImpl).pullRequestState("tok", 5)).toEqual({
        ok: true,
        value: { state: "open", merged: false, head, mergeable: read, nodeId: "PR_5" },
      });
    },
  );

  it("reads the merge state, review decision, pending code owner requests and auto-merge in one query", async () => {
    const { seen, fetchImpl } = fakeFetch(() =>
      json({
        data: {
          repository: {
            pullRequest: {
              isDraft: false,
              changedFiles: 0,
              mergeStateStatus: "BLOCKED",
              reviewDecision: "REVIEW_REQUIRED",
              autoMergeRequest: { enabledAt: "2026-12-19T00:00:00Z" },
              reviewRequests: { nodes: [{ asCodeOwner: false }, { asCodeOwner: true }] },
            },
          },
        },
      }),
    );
    expect(await gitHubRepositoryApi(settings, fetchImpl).pullRequestMergeState("tok", 5)).toEqual({
      ok: true,
      value: {
        draft: false,
        changedFiles: 0,
        mergeStateStatus: "BLOCKED",
        reviewDecision: "REVIEW_REQUIRED",
        codeOwnerRequested: true,
        autoMergeReserved: true,
      },
    });
    expect(seen[0]).toMatchObject({
      method: "POST",
      url: "https://api.example.test/graphql",
      body: { variables: { owner: "octo", name: "repo", number: 5 } },
    });
  });

  it("names the permission when GitHub refuses to answer the merge state", async () => {
    const { fetchImpl } = fakeFetch(() => json({ message: "Resource not accessible" }, 403));
    expect(await gitHubRepositoryApi(settings, fetchImpl).pullRequestMergeState("tok", 5)).toEqual({
      ok: false,
      error:
        "reading the pull request's merge state: GitHub refused; the GitHub App may need the Pull requests: read permission",
    });
  });
});

describe("the server's own merging (ADR 0008 decisions 25 and 27)", () => {
  it("merges with a merge commit only while the head is the one it saw", async () => {
    const { seen, fetchImpl } = fakeFetch(() => json({ merged: true, sha: "m" }));
    expect(await gitHubRepositoryApi(settings, fetchImpl).mergePullRequest("tok", 5, "h")).toEqual({
      ok: true,
      value: undefined,
    });
    expect(seen[0]).toMatchObject({
      method: "PUT",
      url: "https://api.example.test/repos/octo/repo/pulls/5/merge",
      body: { sha: "h", merge_method: "merge" },
    });
  });

  it("reports a merge GitHub refused, with its message", async () => {
    const { fetchImpl } = fakeFetch(() => json({ message: "Head branch was modified" }, 409));
    expect(await gitHubRepositoryApi(settings, fetchImpl).mergePullRequest("tok", 5, "h")).toEqual({
      ok: false,
      error: "merging the pull request: HTTP 409 Head branch was modified",
    });
  });

  it("closes a pull request without merging it", async () => {
    const { seen, fetchImpl } = fakeFetch(() => json({ number: 5, state: "closed" }));
    expect(await gitHubRepositoryApi(settings, fetchImpl).closePullRequest("tok", 5)).toEqual({
      ok: true,
      value: undefined,
    });
    expect(seen[0]).toMatchObject({
      method: "PATCH",
      url: "https://api.example.test/repos/octo/repo/pulls/5",
      body: { state: "closed" },
    });
  });

  it("names the permission when GitHub refuses to close", async () => {
    const { fetchImpl } = fakeFetch(() => json({ message: "Resource not accessible" }, 403));
    expect(await gitHubRepositoryApi(settings, fetchImpl).closePullRequest("tok", 5)).toEqual({
      ok: false,
      error:
        "closing the pull request: GitHub refused; the GitHub App may need the Pull requests: write permission",
    });
  });

  it.each([true, false])(
    "reads whether the repository allows auto-merge (%s) from the repository (ADR 0009)",
    async (allowed) => {
      const { seen, fetchImpl } = fakeFetch(() =>
        json({ full_name: "octo/repo", allow_auto_merge: allowed }),
      );
      expect(await gitHubRepositoryApi(settings, fetchImpl).autoMergeAllowed("tok")).toEqual({
        ok: true,
        value: allowed,
      });
      expect(seen[0]).toMatchObject({
        method: "GET",
        url: "https://api.example.test/repos/octo/repo",
      });
      expect(seen[0]?.headers.get("authorization")).toBe("Bearer tok");
    },
  );

  it.each([
    ["leaves the setting out", () => json({ full_name: "octo/repo" })],
    ["refuses", () => json({ message: "Resource not accessible" }, 403)],
  ])(
    "names the Contents: write permission when GitHub %s, never reading it as not allowed",
    async (_case, answer) => {
      const { fetchImpl } = fakeFetch(answer);
      expect(await gitHubRepositoryApi(settings, fetchImpl).autoMergeAllowed("tok")).toEqual({
        ok: false,
        error:
          "reading whether the repository allows auto-merge: GitHub refused; the GitHub App may need the Contents: write permission",
      });
    },
  );

  it("refuses a pull request answer of an unexpected shape", async () => {
    const { fetchImpl } = fakeFetch(() =>
      json({ state: "draft", merged: false, head: { sha: "not-a-commit" } }),
    );
    const read = await gitHubRepositoryApi(settings, fetchImpl).pullRequestState("tok", 5);
    expect(read.ok).toBe(false);
  });
});

describe("gitAuthorization", () => {
  it("is the Basic header git sends for an installation token over https", () => {
    expect(gitAuthorization("ghs_abc")).toBe(
      `Basic ${Buffer.from("x-access-token:ghs_abc").toString("base64")}`,
    );
  });
});

describe("issueToken", () => {
  it("signs as the App, finds the installation, and asks for a token of one repository", async () => {
    const { seen, fetchImpl } = fakeFetch((request) =>
      request.url.endsWith("/repos/octo/repo/installation")
        ? json({ id: 77 })
        : json({ token: "ghs_issued" }, 201),
    );
    const api = gitHubRepositoryApi(settings, fetchImpl, () => 1_800_000_000);
    expect(await api.issueToken()).toEqual({ ok: true, value: "ghs_issued" });

    const [lookup, issue] = seen;
    expect(lookup?.method).toBe("GET");
    expect(issue?.url).toBe("https://api.example.test/app/installations/77/access_tokens");
    expect(issue?.method).toBe("POST");
    expect(issue?.body).toEqual({ repositories: ["repo"], permissions: TOKEN_PERMISSIONS });
    const jwt = (issue?.headers.get("authorization") ?? "").replace(/^Bearer /, "");
    const [header = "", payload = "", signature = ""] = jwt.split(".");
    expect(JSON.parse(Buffer.from(payload, "base64url").toString())).toEqual({
      iat: 1_800_000_000 - 60,
      exp: 1_800_000_000 + 540,
      iss: "12345",
    });
    expect(
      verify(
        "sha256",
        Buffer.from(`${header}.${payload}`),
        publicKey,
        Buffer.from(signature, "base64url"),
      ),
    ).toBe(true);
  });

  it("uses the configured installation without looking it up", async () => {
    const { seen, fetchImpl } = fakeFetch(() => json({ token: "t" }, 201));
    const api = gitHubRepositoryApi({ ...settings, installationId: 9 }, fetchImpl);
    expect(await api.issueToken()).toEqual({ ok: true, value: "t" });
    expect(seen.map((request) => request.url)).toEqual([
      "https://api.example.test/app/installations/9/access_tokens",
    ]);
  });

  it("reports GitHub's refusal and a key that cannot sign, without throwing", async () => {
    const refused = fakeFetch(() => json({ message: "Bad credentials" }, 401));
    expect(
      await gitHubRepositoryApi({ ...settings, installationId: 9 }, refused.fetchImpl).issueToken(),
    ).toEqual({ ok: false, error: "issuing an installation token: HTTP 401 Bad credentials" });
    const badKey = gitHubRepositoryApi(
      { ...settings, privateKey: () => Promise.resolve("not a key") },
      refused.fetchImpl,
    );
    expect(await badKey.issueToken()).toMatchObject({ ok: false });
  });

  it("reports a network failure as a refusal", async () => {
    const failing = (() => Promise.reject(new Error("offline"))) as typeof fetch;
    expect(
      await gitHubRepositoryApi({ ...settings, installationId: 9 }, failing).issueToken(),
    ).toEqual({ ok: false, error: "issuing an installation token: offline" });
  });
});

describe("pull requests", () => {
  it("patches both pull request fields with the installation token", async () => {
    const { seen, fetchImpl } = fakeFetch(() => json({ number: 5, html_url: "u", node_id: "n" }));
    const api = gitHubRepositoryApi(settings, fetchImpl);
    const body = { title: "New", body: "Details" };
    expect(await api.updatePullRequest("tok", 5, body)).toEqual({
      ok: true,
      value: { number: 5, url: "u", nodeId: "n" },
    });
    expect(seen[0]).toMatchObject({
      method: "PATCH",
      url: "https://api.example.test/repos/octo/repo/pulls/5",
      body,
    });
    expect(seen[0]?.headers.get("authorization")).toBe("Bearer tok");
  });

  it("reads the open pull request title and treats a null body as empty", async () => {
    const pull = { number: 5, html_url: "u", node_id: "n", title: "Fix", body: null };
    const { fetchImpl } = fakeFetch(() => json([pull]));
    const api = gitHubRepositoryApi(settings, fetchImpl);
    expect(await api.findOpenPullRequest("tok", "aiorg/t-1")).toEqual({
      ok: true,
      value: { number: 5, url: "u", nodeId: "n", title: "Fix", body: "" },
    });
  });

  it("still finds an open pull request listed without its title and body", async () => {
    const pull = { number: 5, html_url: "u", node_id: "n" };
    const { fetchImpl } = fakeFetch(() => json([pull]));
    const api = gitHubRepositoryApi(settings, fetchImpl);
    expect(await api.findOpenPullRequest("tok", "aiorg/t-1")).toStrictEqual({
      ok: true,
      value: { number: 5, url: "u", nodeId: "n" },
    });
  });

  it("finds the open pull request of the branch and creates one", async () => {
    const { seen, fetchImpl } = fakeFetch((request) =>
      request.method === "GET"
        ? json([])
        : json({ number: 5, html_url: "https://example.test/pull/5", node_id: "PR_5" }, 201),
    );
    const api = gitHubRepositoryApi(settings, fetchImpl);
    expect(await api.findOpenPullRequest("tok", "aiorg/t-1")).toEqual({
      ok: true,
      value: undefined,
    });
    expect(seen[0]?.url).toBe(
      "https://api.example.test/repos/octo/repo/pulls?head=octo%3Aaiorg%2Ft-1&state=open&per_page=1",
    );
    expect(seen[0]?.headers.get("authorization")).toBe("Bearer tok");
    const request = { title: "T", body: "B", head: "aiorg/t-1", base: "main", draft: true };
    expect(await api.createPullRequest("tok", request)).toEqual({
      ok: true,
      value: { number: 5, url: "https://example.test/pull/5", nodeId: "PR_5" },
    });
    expect(seen[1]?.body).toEqual(request);
  });

  it("enables auto-merge through GraphQL and reports its errors", async () => {
    const { seen, fetchImpl } = fakeFetch(() =>
      json({ errors: [{ message: "Auto merge is not allowed" }] }),
    );
    const api = gitHubRepositoryApi(settings, fetchImpl);
    const pr = { number: 5, url: "u", nodeId: "PR_5" };
    expect(await api.enableAutoMerge("tok", pr)).toEqual({
      ok: false,
      error: "enabling auto-merge: Auto merge is not allowed",
    });
    expect(seen[0]?.url).toBe("https://api.example.test/graphql");
    expect(seen[0]?.body).toMatchObject({ variables: { id: "PR_5" } });
  });

  it("uses GitHub Enterprise's GraphQL endpoint next to /api/v3", async () => {
    const { seen, fetchImpl } = fakeFetch(() => json({ data: {} }));
    const api = gitHubRepositoryApi({ ...settings, apiUrl: "https://ghe.test/api/v3" }, fetchImpl);
    expect(await api.enableAutoMerge("tok", { nodeId: "n" })).toEqual({
      ok: true,
      value: undefined,
    });
    expect(seen[0]?.url).toBe("https://ghe.test/api/graphql");
  });
});

describe("checks", () => {
  it("omits null and empty check output fields", async () => {
    const run = { name: "check", status: "completed", conclusion: "failure" };
    const output = { title: "T", summary: "", text: null, annotations_count: 2 };
    const { fetchImpl } = fakeFetch(() =>
      json({
        check_runs: [
          { ...run, id: 1, output },
          { ...run, id: 2, output: null },
        ],
      }),
    );
    expect(await gitHubRepositoryApi(settings, fetchImpl).checkRuns("tok", "abc")).toEqual({
      ok: true,
      value: [
        { ...run, id: 1, app: undefined, output: { title: "T", annotationsCount: 2 } },
        { ...run, id: 2, app: undefined },
      ],
    });
  });

  it("maps check annotations and falls back to the title and notice level", async () => {
    const { seen, fetchImpl } = fakeFetch(() =>
      json([
        { path: "a", start_line: 2, annotation_level: "failure", message: "bad" },
        { path: "b", start_line: null, message: null, title: "missing" },
        { path: "c" },
      ]),
    );
    const api = gitHubRepositoryApi(settings, fetchImpl);
    expect(await api.checkRunAnnotations("tok", 7, 10)).toEqual({
      ok: true,
      value: [
        { path: "a", line: 2, level: "failure", message: "bad" },
        { path: "b", level: "notice", message: "missing" },
        { path: "c", level: "notice", message: "" },
      ],
    });
    expect(seen[0]?.url).toBe(
      "https://api.example.test/repos/octo/repo/check-runs/7/annotations?per_page=10",
    );
  });

  it("lists the check runs of a commit with the app that ran them", async () => {
    const { fetchImpl } = fakeFetch(() =>
      json({
        total_count: 2,
        check_runs: [
          {
            id: 1,
            name: "gates",
            status: "completed",
            conclusion: "failure",
            app: { slug: "github-actions" },
          },
          { id: 2, name: "other", status: "in_progress", conclusion: null, app: null },
        ],
      }),
    );
    const api = gitHubRepositoryApi(settings, fetchImpl);
    expect(await api.checkRuns("tok", "abc")).toEqual({
      ok: true,
      value: [
        { id: 1, name: "gates", status: "completed", conclusion: "failure", app: "github-actions" },
        { id: 2, name: "other", status: "in_progress", conclusion: null, app: undefined },
      ],
    });
  });

  it("refuses an answer of an unexpected shape", async () => {
    const { fetchImpl } = fakeFetch(() => json({ check_runs: [{ id: "x" }] }));
    expect(await gitHubRepositoryApi(settings, fetchImpl).checkRuns("tok", "abc")).toEqual({
      ok: false,
      error: "listing the commit's check runs: the answer has an unexpected shape",
    });
  });

  it("follows the log's redirect without the token and keeps only the end", async () => {
    const { seen, fetchImpl } = fakeFetch((request) =>
      request.url.includes("/actions/jobs/")
        ? new Response(null, {
            status: 302,
            headers: { location: "https://storage.test/log?sig=1" },
          })
        : new Response("first line\nlast line\n"),
    );
    const api = gitHubRepositoryApi(settings, fetchImpl);
    expect(await api.jobLogTail("tok", 42, 10)).toEqual({ ok: true, value: "last line\n" });
    expect(seen.map((request) => request.url)).toEqual([
      "https://api.example.test/repos/octo/repo/actions/jobs/42/logs",
      "https://storage.test/log?sig=1",
    ]);
    expect(seen[0]?.headers.get("authorization")).toBe("Bearer tok");
    expect(seen[1]?.headers.get("authorization")).toBeNull();
  });
});

describe("pull request comments (ADR 0008 decision 7)", () => {
  /** An author as GraphQL answers it: a bot's login comes without `[bot]`. */
  const author = (login: string, databaseId?: number) => ({
    ...(login.endsWith("[bot]")
      ? { __typename: "Bot", login: login.slice(0, -"[bot]".length) }
      : { __typename: "User", login }),
    ...(databaseId === undefined ? {} : { databaseId }),
  });
  const node = (id: number, login: string | null, extra = {}) => ({
    databaseId: id,
    url: `https://github.example/pull/7#c${String(id)}`,
    body: `body ${String(id)}`,
    author: login === null ? null : author(login, id * 10),
    ...extra,
  });

  it("writes a bot's login with [bot] as the author list does, and keeps one that has it", async () => {
    const api = gitHubRepositoryApi(
      settings,
      fakeFetch(() =>
        json({
          data: {
            repository: {
              pullRequest: {
                reviewThreads: { nodes: [] },
                reviews: { nodes: [] },
                comments: {
                  nodes: [
                    node(1, "reviewer[bot]"),
                    { ...node(2, null), author: { __typename: "Bot", login: "other[bot]" } },
                    { ...node(3, null), author: { __typename: "User", login: "owner" } },
                  ],
                },
              },
            },
          },
        }),
      ).fetchImpl,
    );
    const read = await api.pullRequestDiscussion("tok", 7);
    expect(read.ok && read.value.comments.map((comment) => comment.author.login)).toEqual([
      "reviewer[bot]",
      "other[bot]",
      "owner",
    ]);
  });

  it("reads the threads, reviews and conversation comments in one GraphQL query", async () => {
    const { seen, fetchImpl } = fakeFetch(() =>
      json({
        data: {
          repository: {
            pullRequest: {
              reviewThreads: {
                nodes: [
                  {
                    id: "PRRT_1",
                    isResolved: false,
                    path: "README.md",
                    line: null,
                    comments: { nodes: [node(1, "reviewer[bot]")] },
                  },
                ],
              },
              reviews: { nodes: [node(2, "owner", { state: "COMMENTED" })] },
              comments: { nodes: [node(3, null)] },
            },
          },
        },
      }),
    );
    const api = gitHubRepositoryApi(settings, fetchImpl);
    expect(await api.pullRequestDiscussion("tok", 7)).toEqual({
      ok: true,
      value: {
        threads: [
          {
            id: "PRRT_1",
            resolved: false,
            path: "README.md",
            comments: [
              {
                id: 1,
                author: { login: "reviewer[bot]", id: 10 },
                url: "https://github.example/pull/7#c1",
                body: "body 1",
              },
            ],
          },
        ],
        reviews: [
          {
            id: 2,
            author: { login: "owner", id: 20 },
            url: "https://github.example/pull/7#c2",
            body: "body 2",
            state: "COMMENTED",
          },
        ],
        // A deleted account is GitHub's ghost.
        comments: [
          {
            id: 3,
            author: { login: "ghost" },
            url: "https://github.example/pull/7#c3",
            body: "body 3",
          },
        ],
      },
    });
    expect(seen[0]?.url).toBe("https://api.example.test/graphql");
    expect(seen[0]?.body).toMatchObject({ variables: { owner: "octo", name: "repo", number: 7 } });
  });

  it("passes on GraphQL errors, and names the permission GitHub refused for", async () => {
    const errors = gitHubRepositoryApi(
      settings,
      fakeFetch(() => json({ errors: [{ message: "Could not resolve to a PullRequest" }] }))
        .fetchImpl,
    );
    expect(await errors.pullRequestDiscussion("tok", 7)).toEqual({
      ok: false,
      error: "reading the pull request's comments: Could not resolve to a PullRequest",
    });
    const refused = gitHubRepositoryApi(
      settings,
      fakeFetch(() => json({ message: "Resource not accessible by integration" }, 403)).fetchImpl,
    );
    expect(await refused.pullRequestDiscussion("tok", 7)).toEqual({
      ok: false,
      error:
        "reading the pull request's comments: GitHub refused; the GitHub App may need the Pull requests: read permission",
    });
    expect(await refused.writeAccessOf("tok", "someone")).toEqual({
      ok: false,
      error:
        "reading the repository permission of someone: GitHub refused; the GitHub App may need the Metadata: read permission",
    });
  });

  it.each([
    ["admin", "write"],
    ["write", "write"],
    ["read", "no-write"],
    ["none", "no-write"],
  ])("reads the permission %s as %s", async (permission, access) => {
    const { seen, fetchImpl } = fakeFetch(() => json({ permission, role_name: permission }));
    const api = gitHubRepositoryApi(settings, fetchImpl);
    expect(await api.writeAccessOf("tok", "a-user")).toEqual({ ok: true, value: access });
    expect(seen[0]?.url).toBe(
      "https://api.example.test/repos/octo/repo/collaborators/a-user/permission",
    );
  });

  it("replies in a thread, then reads who wrote in it", async () => {
    const { seen, fetchImpl } = fakeFetch((request) =>
      JSON.stringify(request.body).includes("addPullRequestReviewThreadReply")
        ? json({
            data: {
              addPullRequestReviewThreadReply: {
                comment: { databaseId: 9, url: "u9", author: author("app[bot]", 5) },
              },
            },
          })
        : json({
            data: {
              node: {
                pullRequest: { number: 7 },
                comments: {
                  nodes: [{ author: author("owner") }, { author: author("app[bot]") }],
                },
              },
            },
          }),
    );
    const api = gitHubRepositoryApi(settings, fetchImpl);
    expect(await api.replyInThread("tok", "PRRT_1", "Fixed.")).toEqual({
      ok: true,
      value: {
        id: 9,
        url: "u9",
        author: { login: "app[bot]", id: 5 },
        threadAuthors: [{ login: "owner" }, { login: "app[bot]" }],
      },
    });
    expect(seen[0]?.body).toMatchObject({ variables: { id: "PRRT_1", body: "Fixed." } });
  });

  it("finds no pull request for an id that is no review thread", async () => {
    const api = gitHubRepositoryApi(
      settings,
      fakeFetch(() => json({ data: { node: {} } })).fetchImpl,
    );
    expect(await api.reviewThreadPullRequest("tok", "I_issue")).toEqual({
      ok: true,
      value: undefined,
    });
  });

  it("comments on the pull request's conversation", async () => {
    const { seen, fetchImpl } = fakeFetch(() => json({ id: 8, html_url: "u8" }, 201));
    const api = gitHubRepositoryApi(settings, fetchImpl);
    expect(await api.addConversationComment("tok", 7, "Done.")).toEqual({
      ok: true,
      value: { id: 8, url: "u8" },
    });
    expect(seen[0]).toMatchObject({
      url: "https://api.example.test/repos/octo/repo/issues/7/comments",
      method: "POST",
      body: { body: "Done." },
    });
  });
});
