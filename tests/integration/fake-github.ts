import { execFile } from "node:child_process";
import { generateKeyPairSync, verify, type KeyObject } from "node:crypto";
import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

// A stand-in for the GitHub API the server publishes through (ADR 0007), served from the test
// process. It checks the App's JWT and the installation token like GitHub would, and plays CI:
// a pushed commit whose README.md contains "BROKEN" fails the "gates" check, with a job log.
// A pull request whose head does not merge into main without conflicts is not mergeable, and
// one with auto-merge on is merged once its head passes and is mergeable (ADR 0008).

export const FAKE_REPOSITORY = "octo/fixture";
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

export interface FakeGitHub {
  readonly url: string;
  readonly privateKeyPem: string;
  /** Every request, in order. */
  readonly requests: readonly FakeRequest[];
  /**
   * Opens a pull request as someone would on GitHub, outside the server (as the executors of
   * before ADR 0008 did, with nothing recorded): returns its number.
   */
  openPullRequest(pull: { readonly head: string; readonly autoMerge: boolean }): number;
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

export const startFakeGitHub = async (upstream: string): Promise<FakeGitHub> => {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const requests: FakeRequest[] = [];
  const pulls: {
    number: number;
    head: string;
    title: string;
    body: string;
    autoMerge: boolean;
    merged: boolean;
  }[] = [];
  const logs = new Map<number, string>();
  let nextJob = 1000;
  let url = "";
  const repo = `/repos/${FAKE_REPOSITORY}`;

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

    if (method === "GET" && target.pathname === `${repo}/pulls`) {
      const head = target.searchParams.get("head") ?? "";
      const open = pulls.filter(
        (pull) => !pull.merged && `${FAKE_REPOSITORY.split("/")[0] ?? ""}:${pull.head}` === head,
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
      } = body as {
        head: string;
        title: string;
        body: string;
      };
      const pull = {
        number: pulls.length + 1,
        head,
        title,
        body: description,
        autoMerge: false,
        merged: false,
      };
      pulls.push(pull);
      return send(res, 201, pullResponse(pull));
    }
    if (method === "PATCH" && target.pathname.startsWith(`${repo}/pulls/`)) {
      const pull = pulls.find((item) => target.pathname === `${repo}/pulls/${String(item.number)}`);
      if (pull === undefined) return send(res, 404, { message: "Not Found" });
      const update = body as { title: string; body: string };
      pull.title = update.title;
      pull.body = update.body;
      return send(res, 200, pullResponse(pull));
    }
    if (method === "GET" && target.pathname.startsWith(`${repo}/pulls/`)) {
      // Reading a pull request merges it first if auto-merge is on and its head passes, like
      // GitHub would have done meanwhile (ADR 0008).
      const pull = pulls.find((item) => target.pathname === `${repo}/pulls/${String(item.number)}`);
      if (pull === undefined) return send(res, 404, { message: "Not Found" });
      const sha = await branchHead(upstream, pull.head);
      const mergeable = sha !== "" && (await mergesCleanly(upstream, sha));
      if (pull.autoMerge && !pull.merged && mergeable) {
        const verdict = await verdictOf(sha);
        pull.merged = !verdict.broken && !verdict.incomplete;
      }
      return send(res, 200, {
        ...pullResponse(pull),
        state: pull.merged ? "closed" : "open",
        merged: pull.merged,
        mergeable: pull.merged ? null : mergeable,
        head: { ref: pull.head, sha },
      });
    }
    if (method === "POST" && target.pathname === "/graphql") {
      const { variables } = body as { variables: { id: string } };
      const pull = pulls.find((item) => pullResponse(item).node_id === variables.id);
      if (pull !== undefined) pull.autoMerge = true;
      return send(res, 200, { data: { enablePullRequestAutoMerge: { clientMutationId: null } } });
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
    openPullRequest: ({ head, autoMerge }) => {
      const number = pulls.length + 1;
      pulls.push({
        number,
        head,
        title: "Opened before ADR 0008",
        body: "Done.",
        autoMerge,
        merged: false,
      });
      return number;
    },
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
