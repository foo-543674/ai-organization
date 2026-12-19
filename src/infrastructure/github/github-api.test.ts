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
  it("asks for a token that may only read pull requests and checks", async () => {
    const { seen, fetchImpl } = fakeFetch(() => json({ token: "ghs_watch" }, 201));
    const api = gitHubRepositoryApi({ ...settings, installationId: 9 }, fetchImpl);
    expect(await api.issueWatchToken()).toEqual({ ok: true, value: "ghs_watch" });
    expect(seen.map((request) => request.body)).toEqual([
      { repositories: ["repo"], permissions: { pull_requests: "read", checks: "read" } },
    ]);
    expect(WATCH_PERMISSIONS).toEqual({ pull_requests: "read", checks: "read" });
  });

  it("reads whether a pull request is open, merged, and its head commit", async () => {
    const head = "d".repeat(40);
    const { seen, fetchImpl } = fakeFetch(() =>
      json({ number: 5, state: "closed", merged: true, head: { ref: "aiorg/t-1", sha: head } }),
    );
    const api = gitHubRepositoryApi(settings, fetchImpl);
    expect(await api.pullRequestState("tok", 5)).toEqual({
      ok: true,
      value: { state: "closed", merged: true, head },
    });
    expect(seen[0]).toMatchObject({
      method: "GET",
      url: "https://api.example.test/repos/octo/repo/pulls/5",
    });
    expect(seen[0]?.headers.get("authorization")).toBe("Bearer tok");
  });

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
    expect(await api.enableAutoMerge("tok", { number: 1, url: "u", nodeId: "n" })).toEqual({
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

describe("pull request feedback (ADR 0008 decision 11)", () => {
  const author = (login: string, bot = false) => ({ __typename: bot ? "Bot" : "User", login });
  const node = (
    databaseId: number | null,
    who: ReturnType<typeof author> | null,
    body: string,
  ) => ({
    databaseId,
    url: `https://github.test/c/${String(databaseId)}`,
    body,
    author: who,
  });

  it("reads threads, reviews and comments with lower-case logins and bots named as [bot]", async () => {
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
                    path: "a.ts",
                    line: null,
                    comments: { nodes: [node(11, author("Reviewer", true), "rename")] },
                  },
                ],
              },
              reviews: { nodes: [node(21, author("Owner"), "LGTM"), node(null, null, "lost")] },
              comments: { nodes: [node(31, author("aiorg", true), "replied")] },
            },
          },
        },
      }),
    );
    const api = gitHubRepositoryApi(settings, fetchImpl);
    expect(await api.pullRequestFeedback("tok", 7, "aiorg[bot]")).toEqual({
      ok: true,
      value: {
        threads: [
          {
            id: "PRRT_1",
            resolved: false,
            path: "a.ts",
            comments: [
              {
                author: "reviewer[bot]",
                bySelf: false,
                url: "https://github.test/c/11",
                body: "rename",
              },
            ],
          },
        ],
        comments: [
          {
            id: "review-21",
            author: "owner",
            bySelf: false,
            url: "https://github.test/c/21",
            body: "LGTM",
          },
          {
            id: "comment-31",
            author: "aiorg[bot]",
            bySelf: true,
            url: "https://github.test/c/31",
            body: "replied",
          },
        ],
      },
    });
    expect(seen[0]?.url).toBe("https://api.example.test/graphql");
    expect(seen[0]?.headers.get("authorization")).toBe("Bearer tok");
    expect(seen[0]?.body).toMatchObject({ variables: { owner: "octo", name: "repo", number: 7 } });
  });

  it("reports GraphQL errors and a missing pull request", async () => {
    const refused = gitHubRepositoryApi(
      settings,
      fakeFetch(() => json({ errors: [{ message: "Resource not accessible by integration" }] }))
        .fetchImpl,
    );
    expect(await refused.pullRequestFeedback("tok", 7, "a[bot]")).toEqual({
      ok: false,
      error: "reading the pull request's feedback: Resource not accessible by integration",
    });
    const missing = gitHubRepositoryApi(
      settings,
      fakeFetch(() => json({ data: { repository: { pullRequest: null } } })).fetchImpl,
    );
    expect(await missing.pullRequestFeedback("tok", 7, "a[bot]")).toEqual({
      ok: false,
      error: "reading the pull request's feedback: no such pull request",
    });
  });

  it("names the App's bot account from its slug, asking GitHub only once", async () => {
    const { seen, fetchImpl } = fakeFetch(() => json({ slug: "AIorg-Box" }));
    const api = gitHubRepositoryApi(settings, fetchImpl, () => 1_800_000_000);
    expect(await api.appLogin()).toEqual({ ok: true, value: "aiorg-box[bot]" });
    expect(await api.appLogin()).toEqual({ ok: true, value: "aiorg-box[bot]" });
    expect(seen.map((request) => request.url)).toEqual(["https://api.example.test/app"]);
    const jwt = seen[0]?.headers.get("authorization")?.slice("Bearer ".length) ?? "";
    const [header = "", payload = "", signature = ""] = jwt.split(".");
    expect(
      verify(
        "sha256",
        Buffer.from(`${header}.${payload}`),
        publicKey,
        Buffer.from(signature, "base64url"),
      ),
    ).toBe(true);
  });

  it("replies in a thread, resolves it and comments on the conversation", async () => {
    const { seen, fetchImpl } = fakeFetch((request) => {
      const query = JSON.stringify(request.body);
      if (request.url.endsWith("/issues/7/comments"))
        return json({ html_url: "https://github.test/c/3" }, 201);
      if (query.includes("addPullRequestReviewThreadReply"))
        return json({
          data: {
            addPullRequestReviewThreadReply: { comment: { url: "https://github.test/c/2" } },
          },
        });
      return json({ data: { resolveReviewThread: { thread: { isResolved: true } } } });
    });
    const api = gitHubRepositoryApi(settings, fetchImpl);
    expect(await api.replyToReviewThread("tok", "PRRT_1", "Done.")).toEqual({
      ok: true,
      value: "https://github.test/c/2",
    });
    expect(await api.resolveReviewThread("tok", "PRRT_1")).toEqual({ ok: true, value: undefined });
    expect(await api.commentOnPullRequest("tok", 7, "Thanks.")).toEqual({
      ok: true,
      value: "https://github.test/c/3",
    });
    expect(seen.map((request) => request.body)).toEqual([
      expect.objectContaining({ variables: { thread: "PRRT_1", body: "Done." } }),
      expect.objectContaining({ variables: { thread: "PRRT_1" } }),
      { body: "Thanks." },
    ]);
    expect(seen[2]?.url).toBe("https://api.example.test/repos/octo/repo/issues/7/comments");
  });
});
