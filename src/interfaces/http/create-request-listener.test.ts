import type { AgentIdentity } from "../../domain/agent-identity.js";
import type { AgentId } from "../../domain/ids.js";
import { Agent } from "node:http";
import { contextAdditionsResponse } from "../../contract/context-additions.js";
import { fileContextStore } from "../../infrastructure/context/file-context-store.js";
import { randomContextAdditionIdIssuer } from "../../infrastructure/ids/random-id-issuers.js";
import { sqliteContextAdditionRepository } from "../../infrastructure/sqlite/sqlite-context-addition-repository.js";
import { sqliteEscalationRepository } from "../../infrastructure/sqlite/sqlite-escalation-repository.js";
import { decisionResponse, escalationsResponse } from "../../contract/escalations.js";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { workBoardResponse } from "../../contract/work-board.js";
import type {
  EscalationId,
  OrganizationId,
  PullRequestHandoffId,
  TaskId,
} from "../../domain/ids.js";
import { blockerOf } from "../../domain/pull-request-watch.js";
import type { PullRequestHandoffRepository } from "../../application/pull-request-handoff-repository.js";
import type { EventId } from "../../domain/organization-event.js";
import { openDatabase } from "../../infrastructure/sqlite/open-database.js";
import { sqliteTaskRepository } from "../../infrastructure/sqlite/sqlite-task-repository.js";
import { sqlitePullRequestHandoffRepository } from "../../infrastructure/sqlite/sqlite-pull-request-handoff-repository.js";
import { createOwnerListener, createAgentListener } from "./create-request-listener.js";
import { BODY_LIMIT_BYTES } from "./read-json-body.js";
import type {
  CodePublication,
  CommitMade,
  PublicationRefused,
  WorkflowFinding,
} from "../../application/code-publication.js";
import { sqlitePushHoldRepository } from "../../infrastructure/sqlite/sqlite-push-hold-repository.js";
import { err, ok, type Result } from "../../domain/result.js";
let agentServer: Server;
let socketPath: string;
const executor = (name = "agent-a", target = "t-1"): AgentIdentity => ({
  role: "executor",
  agentId: name as AgentId,
  trigger: { kind: "unclaimed-task-exists", eventId: "e" as EventId, taskId: target as TaskId },
});
const curator: AgentIdentity = {
  role: "context-curator",
  agentId: "c" as AgentId,
  trigger: {
    kind: "decision-recorded",
    eventId: "d" as EventId,
    taskId: "t-1" as TaskId,
    escalationId: "q-1" as EscalationId,
  },
};
let identity: AgentIdentity | undefined;
let peerUid: number;
let onLookup: () => void;

const auth = { authorization: "Bearer secret" };

let published: string[] = [];
let commitOutcome: Result<CommitMade, PublicationRefused> = ok({ commit: "c1", parent: "p1" });
let branch = { head: "c1", base: "p1" };
let workflowFindings: readonly WorkflowFinding[] = [];
let failNextPush = false;
let updateRefusal: PublicationRefused | undefined;
/** Records what reached the publication port; the port itself is tested with real git. */
const fakePublication = (): CodePublication => ({
  commit: (work, message, replaceUnpushed) => {
    published.push(`commit ${work.taskId} ${work.agentId} ${message} ${String(replaceUnpushed)}`);
    return Promise.resolve(commitOutcome);
  },
  // The branch: `head` on top of the last pushed `base`. Workflow findings hold unapproved pushes.
  push: (work, approved) => {
    published.push(
      approved === undefined ? `push ${work.taskId}` : `push ${work.taskId} ${approved.head}`,
    );
    const { head, base } = branch;
    const pushed = () => {
      branch = { head, base: head };
      return Promise.resolve(ok({ branch: `aiorg/${work.taskId}`, commit: head }));
    };
    if (approved === undefined) {
      if (workflowFindings.length === 0) return pushed();
      return Promise.resolve(
        err({
          kind: "workflow-needs-approval",
          commits: { head, base },
          findings: workflowFindings,
        }),
      );
    }
    if (approved.head !== head || approved.base !== base)
      return Promise.resolve(err({ kind: "changed-since-approval" }));
    if (failNextPush) {
      failNextPush = false;
      return Promise.resolve(err({ kind: "git-failed", reason: "remote hung up" }));
    }
    return pushed();
  },
  openPullRequest: (work, pr) => {
    // "p1" is where the task started: nothing was pushed yet.
    if (branch.base === "p1") return Promise.resolve(err({ kind: "not-pushed" }));
    published.push(`pr ${work.taskId} ${pr.title} ${String(pr.draft)} ${String(pr.autoMerge)}`);
    return Promise.resolve(
      ok({
        number: 7,
        url: "https://example.test/pull/7",
        created: true,
        autoMerge: { kind: "not-requested" },
      }),
    );
  },
  updatePullRequest: (work, update) => {
    if (updateRefusal !== undefined) return Promise.resolve(err(updateRefusal));
    if (!published.some((entry) => entry.startsWith(`pr ${work.taskId} `)))
      return Promise.resolve(err({ kind: "pull-request-not-found" }));
    published.push(`update ${work.taskId} ${update.title} ${update.body}`);
    return Promise.resolve(ok({ number: 7, url: "https://example.test/pull/7" }));
  },
  readPullRequest: (work) => {
    published.push(`show ${work.taskId}`);
    if (!published.some((entry) => entry.startsWith(`pr ${work.taskId} `)))
      return Promise.resolve(err({ kind: "pull-request-not-found" }));
    return Promise.resolve(
      ok({ number: 7, url: "https://example.test/pull/7", title: "Fix", body: "Why", bodyCut: 3 }),
    );
  },
  readChecks: (work) => {
    published.push(`checks ${work.taskId}`);
    return Promise.resolve(ok({ commit: "c1", state: "success", checks: [] }));
  },
  reply: (work, number, target, body) => {
    const to =
      target.kind === "thread" ? `${target.threadId} ${String(target.resolve)}` : target.url;
    published.push(`reply ${work.taskId} #${String(number)} ${to} ${body}`);
    return Promise.resolve(
      ok({
        url: "https://example.test/pull/7#reply",
        resolved: target.kind === "thread" && target.resolve,
      }),
    );
  },
});

let handoffRepository: PullRequestHandoffRepository;
let server: Server;
let baseUrl: string;
let allowedHosts: string[] = [];
let webRoot: string;

beforeEach(async () => {
  const root = mkdtempSync(join(tmpdir(), "aiorg-http-"));
  webRoot = join(root, "web");
  mkdirSync(webRoot);
  writeFileSync(join(webRoot, "index.html"), "<html>entry</html>");
  writeFileSync(join(root, "secret.txt"), "do not serve");
  const db = openDatabase(":memory:");
  let event = 0;
  let question = 0;
  let next = 0;
  allowedHosts = [];
  published = [];
  commitOutcome = ok({ commit: "c1", parent: "p1" });
  branch = { head: "c1", base: "p1" };
  workflowFindings = [];
  failNextPush = false;
  updateRefusal = undefined;
  handoffRepository = sqlitePullRequestHandoffRepository(db);
  const deps = {
    pushHolds: sqlitePushHoldRepository(db),
    handoffs: handoffRepository,
    ownerWording: "ja" as const,
    contextStore: fileContextStore({
      organization: join(root, "organization"),
      owner: join(root, "owner"),
    }),
    additions: sqliteContextAdditionRepository(db),
    additionIds: randomContextAdditionIdIssuer,
    tasks: sqliteTaskRepository(db),
    escalations: sqliteEscalationRepository(db),
    escalationIds: { issue: () => `q-${String(++question)}` as EscalationId },
    ids: {
      issue: () => {
        next += 1;
        return `t-${String(next)}` as TaskId;
      },
    },
    eventIds: {
      issue: () => `e-${String(++event)}` as EventId,
    },
    clock: { now: () => new Date("2026-12-14T00:00:00Z") },
    publication: fakePublication(),
    organizationId: "org" as OrganizationId,
    allowedHosts,
    webRoot,
    reportError: () => undefined,
  };
  server = createServer(createOwnerListener(deps, "secret"));
  socketPath = join(root, "agent.sock");
  identity = executor();
  peerUid = 61000;
  onLookup = () => undefined;
  agentServer = createAgentListener(
    deps,
    () => {
      onLookup();
      return Promise.resolve({ uid: peerUid });
    },
    () => identity,
    () => {
      const captured = identity;
      return () => captured;
    },
  );
  await new Promise<void>((resolve) => agentServer.listen(socketPath, resolve));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  allowedHosts.push(`127.0.0.1:${String(port)}`);
  baseUrl = `http://127.0.0.1:${String(port)}`;
});

afterEach(async () => {
  await new Promise<void>((resolve) =>
    agentServer.close(() => {
      resolve();
    }),
  );
  await new Promise<void>((resolve) =>
    server.close(() => {
      resolve();
    }),
  );
  rmSync(join(webRoot, ".."), { recursive: true, force: true });
});

const ownerPost = (path: string, body: unknown) =>
  fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers: { ...auth, "content-type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });

const agentPost = (path: string, body: unknown, agent: Agent | false = false): Promise<Response> =>
  new Promise((resolve, reject) => {
    const req = request(
      { path, socketPath, method: "POST", agent, headers: { "content-type": "application/json" } },
      (res) => {
        let text = "";
        res.on("data", (chunk: Buffer) => {
          text += chunk.toString();
        });
        res.on("end", () => {
          resolve(new Response(text, { status: res.statusCode ?? 500 }));
        });
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    req.end(JSON.stringify(body));
  });
const post = (
  path: string,
  body: unknown,
  actor = path.endsWith("/context") ? curator : executor(),
) => {
  if (path === "/api/requests" || path.endsWith("/decision")) return ownerPost(path, body);
  identity = actor;
  return agentPost(path, body);
};

it("requires the owner credential and separates the listeners", async () => {
  for (const authorization of ["", "Bearer wrong!", "Bearer short"]) {
    const res = await fetch(baseUrl + "/api/work-board", { headers: { authorization } });
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ error: { code: "unauthorized" } });
  }
  expect((await ownerPost("/api/tasks/t-1/claim", {})).status).toBe(404);
  expect((await agentPost("/api/requests", {})).status).toBe(404);
});
it("rejects an unknown run and out-of-scope targets", async () => {
  identity = undefined;
  expect((await agentPost("/api/tasks/t-1/claim", {})).status).toBe(403);
  identity = executor();
  expect((await agentPost("/api/tasks/t-2/claim", {})).status).toBe(403);
});
it("rejects root even when a resolver would accept it", async () => {
  peerUid = 0;
  expect((await agentPost("/api/tasks/t-1/claim", {})).status).toBe(403);
});
it("binds the connection before the peer lookup completes", async () => {
  onLookup = () => {
    identity = executor("new");
  };
  expect((await agentPost("/api/tasks/t-1/claim", {})).status).toBe(403);
});
it("ignores forged ids and rejects a reassigned uid on keep-alive", async () => {
  await ownerPost("/api/requests", { text: "test" });
  const agent = new Agent({ keepAlive: true, maxSockets: 1 });
  try {
    const claim = await agentPost("/api/tasks/t-1/claim", { agentId: "other" }, agent);
    expect(await claim.json()).toMatchObject({ claimedBy: "agent-a" });
    identity = executor("other");
    expect((await agentPost("/api/tasks/t-1/report", { artifact: "x" }, agent)).status).toBe(403);
  } finally {
    agent.destroy();
  }
});
describe("publishing a task's code (ADR 0007)", () => {
  it("shows the claimed task's open pull request or reports it missing", async () => {
    await ownerPost("/api/requests", { text: "test" });
    await agentPost("/api/tasks/t-1/claim", {});
    const path = "/api/tasks/t-1/pull-request";
    const missing = await agentPost(`${path}/show`, {});
    expect(missing.status).toBe(409);
    expect(await missing.json()).toMatchObject({ error: { code: "pull-request-not-found" } });
    await agentPost("/api/tasks/t-1/push", {});
    await agentPost(path, { title: "Fix", body: "Why..." });
    const shown = await agentPost(`${path}/show`, {});
    expect(shown.status).toBe(200);
    expect(await shown.json()).toEqual({
      number: 7,
      url: "https://example.test/pull/7",
      title: "Fix",
      body: "Why",
      bodyCut: 3,
    });
  });
  it("updates only an open pull request and requires a one-line title", async () => {
    await ownerPost("/api/requests", { text: "test" });
    await agentPost("/api/tasks/t-1/claim", {});
    const path = "/api/tasks/t-1/pull-request";
    const update = `${path}/update`;
    const body = { title: "Fix", body: "Why" };
    const missing = await agentPost(update, body);
    expect(missing.status).toBe(409);
    expect(await missing.json()).toMatchObject({ error: { code: "pull-request-not-found" } });
    await agentPost("/api/tasks/t-1/push", {});
    await agentPost(path, body);
    expect((await agentPost(update, { ...body, title: "a\nb" })).status).toBe(400);
    const changed = await agentPost(update, { title: "New", body: "Details" });
    expect(changed.status).toBe(200);
    expect(await changed.json()).toEqual({ number: 7, url: "https://example.test/pull/7" });
    expect(published.at(-1)).toBe("update t-1 New Details");
  });
  it("passes the claimed task's commit, push, pull request and checks to the publication", async () => {
    await ownerPost("/api/requests", { text: "test" });
    await agentPost("/api/tasks/t-1/claim", {});
    const commit = await agentPost("/api/tasks/t-1/commits", {
      message: "Fix it\r\n",
      replaceUnpushed: true,
    });
    expect(commit.status).toBe(201);
    expect(await commit.json()).toEqual({ commit: "c1", parent: "p1" });
    expect((await agentPost("/api/tasks/t-1/push", {})).status).toBe(201);
    const pr = await agentPost("/api/tasks/t-1/pull-request", {
      title: "Fix it",
      body: "",
      draft: true,
    });
    expect(pr.status).toBe(201);
    expect(await pr.json()).toMatchObject({ number: 7, created: true });
    const checks = await agentPost("/api/tasks/t-1/checks", {});
    expect(checks.status).toBe(200);
    expect(await checks.json()).toMatchObject({ state: "success" });
    expect(published).toEqual([
      "commit t-1 agent-a Fix it true",
      "push t-1",
      "pr t-1 Fix it true false",
      "checks t-1",
    ]);
  });
  it("shows the pull request only for the executor holding the task", async () => {
    const path = "/api/tasks/t-1/pull-request/show";
    await ownerPost("/api/requests", { text: "test" });
    expect((await agentPost(path, {})).status).toBe(409);
    await agentPost("/api/tasks/t-1/claim", {});
    identity = executor("other");
    expect((await agentPost(path, {})).status).toBe(409);
    identity = executor("agent-a", "t-2");
    expect((await agentPost(path, {})).status).toBe(403);
    identity = curator;
    expect((await agentPost(path, {})).status).toBe(403);
    expect(published).toEqual([]);
  });
  it("updates the pull request only for the executor holding the task", async () => {
    const update = { title: "Fix it", body: "Done." };
    const path = "/api/tasks/t-1/pull-request/update";
    await ownerPost("/api/requests", { text: "test" });
    expect((await agentPost(path, update)).status).toBe(409);
    await agentPost("/api/tasks/t-1/claim", {});
    identity = executor("other");
    expect((await agentPost(path, update)).status).toBe(409);
    identity = executor("agent-a", "t-2");
    expect((await agentPost(path, update)).status).toBe(403);
    identity = curator;
    expect((await agentPost(path, update)).status).toBe(403);
    expect(published).toEqual([]);
  });
  it("refuses an unclaimed task, another agent's task and invalid text before publishing", async () => {
    await ownerPost("/api/requests", { text: "test" });
    expect((await agentPost("/api/tasks/t-1/push", {})).status).toBe(409);
    await agentPost("/api/tasks/t-1/claim", {});
    identity = executor("other");
    expect((await agentPost("/api/tasks/t-1/push", {})).status).toBe(409);
    identity = executor("agent-a", "t-2");
    expect((await agentPost("/api/tasks/t-1/push", {})).status).toBe(403);
    identity = curator;
    expect((await agentPost("/api/tasks/t-1/push", {})).status).toBe(403);
    identity = executor();
    expect((await agentPost("/api/tasks/t-1/commits", { message: " " })).status).toBe(400);
    const twoLines = { title: "a\nb", body: "" };
    expect((await agentPost("/api/tasks/t-1/pull-request", twoLines)).status).toBe(400);
    expect((await agentPost("/api/tasks/t-9/push", {})).status).toBe(403);
    expect(published).toEqual([]);
  });
  it("answers refused content with its locations only", async () => {
    await ownerPost("/api/requests", { text: "test" });
    await agentPost("/api/tasks/t-1/claim", {});
    commitOutcome = err({
      kind: "content-refused",
      findings: [{ what: "business-term", where: "commit 0123456789ab path" }],
    });
    const res = await agentPost("/api/tasks/t-1/commits", { message: "x" });
    expect(res.status).toBe(422);
    const text = await res.text();
    expect(text).toContain("a business term in commit 0123456789ab path");
    expect(text).toContain("--replace-unpushed");
  });
  it("asks to send the pull request again, not to replace commits, when only its text is refused", async () => {
    await ownerPost("/api/requests", { text: "test" });
    await agentPost("/api/tasks/t-1/claim", {});
    updateRefusal = {
      kind: "content-refused",
      findings: [{ what: "business-term", where: "pull request body" }],
    };
    const res = await agentPost("/api/tasks/t-1/pull-request/update", { title: "t", body: "b" });
    expect(res.status).toBe(422);
    const text = await res.text();
    expect(text).toContain("a business term in pull request body");
    expect(text).toContain("run the same aiorg command again");
    expect(text).not.toContain("--replace-unpushed");
  });
});

describe("replies on the pull request (ADR 0008)", () => {
  const replies = "/api/tasks/t-1/pull-request/replies";
  /** The task awaits its pull request #7, and the watch handed the executor this feedback. */
  const handedFeedback = async () => {
    await ownerPost("/api/requests", { text: "test" });
    await agentPost("/api/tasks/t-1/claim", {});
    await agentPost("/api/tasks/t-1/push", {});
    await agentPost("/api/tasks/t-1/pull-request", { title: "Fix", body: "Why" });
    expect((await agentPost("/api/tasks/t-1/report", { artifact: "done" })).status).toBe(200);
    const at = new Date("2026-12-14T00:01:00Z");
    const handed = await handoffRepository.recordHandOff(
      {
        id: "h-1" as PullRequestHandoffId,
        organizationId: "org" as OrganizationId,
        taskId: "t-1" as TaskId,
        blocker: blockerOf([], {
          threads: [{ id: "PRRT_1", comments: [{ author: "owner", url: "u1", body: "Rename." }] }],
          comments: [
            { id: "review-2", author: "owner", url: "https://example.test/r/2", body: "Docs?" },
          ],
        }),
        head: "c1",
        handedAt: at,
      },
      {
        id: "e-h" as EventId,
        recordedBy: { kind: "server" },
        kind: "pull-request-blocked",
        organizationId: "org" as OrganizationId,
        taskId: "t-1" as TaskId,
        handoffId: "h-1" as PullRequestHandoffId,
        occurredAt: at,
      },
    );
    expect(handed.ok).toBe(true);
    published = [];
  };

  it("replies in a handed thread and resolves it when asked", async () => {
    await handedFeedback();
    const res = await agentPost(replies, { to: "PRRT_1", body: "Renamed.\r\n", resolve: true });
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ url: "https://example.test/pull/7#reply", resolved: true });
    expect(published).toEqual(["reply t-1 #7 PRRT_1 true Renamed."]);
  });

  it("answers a handed review in the conversation and refuses to resolve it", async () => {
    await handedFeedback();
    const refused = await agentPost(replies, { to: "review-2", body: "Done.", resolve: true });
    expect(refused.status).toBe(400);
    expect(await refused.json()).toMatchObject({ error: { code: "resolve-not-applicable" } });
    expect((await agentPost(replies, { to: "review-2", body: "Done." })).status).toBe(201);
    expect(published).toEqual(["reply t-1 #7 https://example.test/r/2 Done."]);
  });

  it("refuses ids it never handed, empty replies and other agents", async () => {
    await handedFeedback();
    const unknown = await agentPost(replies, { to: "PRRT_other", body: "x" });
    expect(unknown.status).toBe(404);
    expect(await unknown.json()).toMatchObject({ error: { code: "reply-target-not-found" } });
    expect((await agentPost(replies, { to: "PRRT_1", body: " " })).status).toBe(400);
    identity = executor("other");
    expect((await agentPost(replies, { to: "PRRT_1", body: "x" })).status).toBe(409);
    identity = curator;
    expect((await agentPost(replies, { to: "PRRT_1", body: "x" })).status).toBe(403);
    expect(published).toEqual([]);
  });

  it("refuses a reply while the task does not await its pull request", async () => {
    await ownerPost("/api/requests", { text: "test" });
    await agentPost("/api/tasks/t-1/claim", {});
    const res = await agentPost(replies, { to: "PRRT_1", body: "x" });
    expect(res.status).toBe(404);
    expect(published).toEqual([]);
  });
});

describe("a push whose workflow changes may reach secrets (ADR 0007)", () => {
  const finding: WorkflowFinding = {
    kind: "term",
    path: ".github/workflows/deploy.yml",
    line: 3,
    term: "secrets",
    text: "token: ${{ secrets.DEPLOY }}",
  };
  const answer = { judgment: "push してよい", reason: "deploy は承知している" };
  const escalations = async () =>
    escalationsResponse.parse(
      await (await fetch(`${baseUrl}/api/escalations`, { headers: auth })).json(),
    ).escalations;
  const holdPush = async () => {
    await ownerPost("/api/requests", { text: "test" });
    await agentPost("/api/tasks/t-1/claim", {});
    workflowFindings = [finding];
    return agentPost("/api/tasks/t-1/push", {});
  };

  it("asks the owner once, and pushes the same commits when the owner approves", async () => {
    const held = await holdPush();
    expect(held.status).toBe(202);
    expect(await held.json()).toEqual({
      state: "awaiting-approval",
      escalationId: "q-1",
      commit: "c1",
      findings: [".github/workflows/deploy.yml:3 secrets"],
    });
    // Pushing the same commits again waits for the same question.
    expect(await (await agentPost("/api/tasks/t-1/push", {})).json()).toMatchObject({
      state: "awaiting-approval",
      escalationId: "q-1",
    });
    const pr = await agentPost("/api/tasks/t-1/pull-request", { title: "t", body: "" });
    expect(pr.status).toBe(409);
    expect(await pr.json()).toMatchObject({ error: { code: "push-awaits-approval" } });
    const [question, ...others] = await escalations();
    expect(others).toEqual([]);
    expect(question).toMatchObject({ id: "q-1", taskId: "t-1", raisedBy: "agent-a" });
    for (const part of ["t-1", "c1", "p1", ".github/workflows/deploy.yml:3 secrets", finding.text])
      expect(question?.question).toContain(part);
    // The owner's screen reads the hold itself, not the question's text.
    expect(question?.pushHold).toEqual({
      state: "awaiting",
      head: "c1",
      base: "p1",
      findings: [finding],
      findingCount: 1,
    });
    expect(published).toEqual(["push t-1", "push t-1"]);

    const unanswered = await ownerPost("/api/escalations/q-1/decision", answer);
    expect(unanswered.status).toBe(400);
    expect(await unanswered.json()).toMatchObject({ error: { code: "push-decision-required" } });
    const approved = await ownerPost("/api/escalations/q-1/decision", {
      ...answer,
      push: "approve",
    });
    expect(approved.status).toBe(200);
    const decided = decisionResponse.parse(await approved.json());
    expect(decided).toMatchObject({
      id: "q-1",
      state: "answered",
      push: { kind: "pushed", branch: "aiorg/t-1", commit: "c1" },
      pushHold: { state: "approved", push: { kind: "pushed" }, head: "c1", findings: [finding] },
    });
    expect(published).toEqual(["push t-1", "push t-1", "push t-1 c1"]);
    expect(branch).toEqual({ head: "c1", base: "c1" });
    expect((await escalations())[0]?.pushHold).toEqual(decided.pushHold);
  });

  it("does not push when the commits changed after the hold, and asks again on the next push", async () => {
    await holdPush();
    branch = { head: "c2", base: "p1" };
    const approved = await ownerPost("/api/escalations/q-1/decision", {
      ...answer,
      push: "approve",
    });
    expect(await approved.json()).toMatchObject({ push: { kind: "changed" } });
    expect(branch).toEqual({ head: "c2", base: "p1" });
    const again = await agentPost("/api/tasks/t-1/push", {});
    expect(again.status).toBe(202);
    expect(await again.json()).toMatchObject({
      state: "awaiting-approval",
      escalationId: "q-2",
      commit: "c2",
      spentApproval: { escalationId: "q-1", commit: "c1" },
    });
    expect(published).toEqual(["push t-1", "push t-1 c1", "push t-1"]);
  });

  it("does not push when the owner rejects, and gives the reason back for the same commits", async () => {
    await holdPush();
    const rejected = await ownerPost("/api/escalations/q-1/decision", {
      judgment: "push しない",
      reason: "本番の secret は渡さない",
      push: "reject",
    });
    expect(await rejected.json()).toMatchObject({
      push: { kind: "rejected" },
      pushHold: { state: "rejected" },
    });
    const again = await agentPost("/api/tasks/t-1/push", {});
    expect(again.status).toBe(409);
    const body = await again.text();
    expect(body).toContain("push-rejected");
    expect(body).toContain("本番の secret は渡さない");
    expect(published).toEqual(["push t-1", "push t-1"]);
    expect(await escalations()).toHaveLength(1);
    expect(branch).toEqual({ head: "c1", base: "p1" });
  });

  it("lets the executor's next push retry an approved push that failed", async () => {
    await holdPush();
    failNextPush = true;
    const approved = await ownerPost("/api/escalations/q-1/decision", {
      ...answer,
      push: "approve",
    });
    expect(await approved.json()).toMatchObject({
      push: { kind: "failed", reason: "git-failed: remote hung up" },
    });
    const retried = await agentPost("/api/tasks/t-1/push", {});
    expect(retried.status).toBe(201);
    expect(await retried.json()).toEqual({ state: "pushed", branch: "aiorg/t-1", commit: "c1" });
    expect(published).toEqual(["push t-1", "push t-1 c1", "push t-1", "push t-1 c1"]);
    expect(await escalations()).toHaveLength(1);
  });

  it("refuses a push decision on an escalation that holds no push", async () => {
    await ownerPost("/api/requests", { text: "test" });
    await agentPost("/api/tasks/t-1/claim", {});
    await agentPost("/api/tasks/t-1/escalations", { question: "A or B?" });
    const res = await ownerPost("/api/escalations/q-1/decision", { ...answer, push: "approve" });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: { code: "no-held-push" } });
    expect(published).toEqual([]);
  });

  it("pushes at once when the workflow changes reach no secret", async () => {
    await ownerPost("/api/requests", { text: "test" });
    await agentPost("/api/tasks/t-1/claim", {});
    const res = await agentPost("/api/tasks/t-1/push", {});
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ state: "pushed", branch: "aiorg/t-1", commit: "c1" });
    expect(await escalations()).toEqual([]);
  });

  it("asks once when the same commits are pushed twice at the same time (F-0004)", async () => {
    await ownerPost("/api/requests", { text: "test" });
    await agentPost("/api/tasks/t-1/claim", {});
    workflowFindings = [finding];
    const both = await Promise.all([
      agentPost("/api/tasks/t-1/push", {}),
      agentPost("/api/tasks/t-1/push", {}),
    ]);
    const ids = await Promise.all(
      both.map(async (res) => ((await res.json()) as { escalationId: string }).escalationId),
    );
    expect(ids).toEqual(["q-1", "q-1"]);
    expect(await escalations()).toHaveLength(1);
  });

  it("cannot be approved from the agent's socket", async () => {
    await holdPush();
    const res = await agentPost("/api/escalations/q-1/decision", { ...answer, push: "approve" });
    expect(res.status).toBe(404);
    expect(published).toEqual(["push t-1"]);
  });
});
// fetch normalizes "..", so a raw request is needed to send a traversal path as-is.
const rawGet = (path: string): Promise<{ status: number; body: string }> =>
  new Promise((resolve, reject) => {
    const req = request(`${baseUrl}${path}`, { method: "GET" }, (res) => {
      let body = "";
      res.on("data", (chunk: Buffer) => (body += chunk.toString()));
      res.on("end", () => {
        resolve({ status: res.statusCode ?? 0, body });
      });
    });
    req.on("error", reject);
    req.path = path;
    req.end();
  });

describe("owner entry point over HTTP", () => {
  it("turns a request into a task that appears on the work board as unclaimed", async () => {
    const created = await post("/api/requests", { text: "資料を集めて" });
    expect(created.status).toBe(201);
    expect(await created.json()).toEqual({ taskId: "t-1" });

    const board = workBoardResponse.parse(
      await (await fetch(`${baseUrl}/api/work-board`, { headers: auth })).json(),
    );
    expect(board.tasks).toEqual([
      {
        id: "t-1",
        request: "資料を集めて",
        state: "unclaimed",
        createdAt: "2026-12-14T00:00:00.000Z",
      },
    ]);
  });

  it("shows which agent is working on a claimed task", async () => {
    await post("/api/requests", { text: "資料を集めて" });
    const claimed = await post("/api/tasks/t-1/claim", {});
    expect(claimed.status).toBe(200);
    const board = workBoardResponse.parse(
      await (await fetch(`${baseUrl}/api/work-board`, { headers: auth })).json(),
    );
    expect(board.tasks[0]).toMatchObject({ state: "claimed", claimedBy: "agent-a" });
  });

  it("answers 409 when a second agent claims the same task", async () => {
    await post("/api/requests", { text: "資料を集めて" });
    await post("/api/tasks/t-1/claim", {});
    const second = await post("/api/tasks/t-1/claim", {}, executor("agent-b"));
    expect(second.status).toBe(409);
    expect(await second.json()).toMatchObject({ error: { code: "already-claimed" } });
  });

  it("shows the artifact once the claiming agent reports the result", async () => {
    await post("/api/requests", { text: "資料を集めて" });
    await post("/api/tasks/t-1/claim", {});
    const reported = await post("/api/tasks/t-1/report", {
      artifact: "集めた資料の一覧",
    });
    expect(reported.status).toBe(200);
    const board = workBoardResponse.parse(
      await (await fetch(`${baseUrl}/api/work-board`, { headers: auth })).json(),
    );
    expect(board.tasks[0]).toMatchObject({
      state: "completed",
      claimedBy: "agent-a",
      artifact: "集めた資料の一覧",
      completedAt: "2026-12-14T00:00:00.000Z",
    });
  });

  it("answers 409 not-claimed when reporting a task nobody claimed", async () => {
    await post("/api/requests", { text: "資料を集めて" });
    const response = await post("/api/tasks/t-1/report", { artifact: "x" });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { code: "not-claimed" } });
  });

  it("answers 409 when another agent reports the result of a claimed task", async () => {
    await post("/api/requests", { text: "資料を集めて" });
    await post("/api/tasks/t-1/claim", {});
    const response = await post("/api/tasks/t-1/report", { artifact: "x" }, executor("agent-b"));
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { code: "claimed-by-another-agent" } });
  });

  it("answers 409 when the result is reported twice", async () => {
    await post("/api/requests", { text: "資料を集めて" });
    await post("/api/tasks/t-1/claim", {});
    await post("/api/tasks/t-1/report", { artifact: "x" });
    const again = await post("/api/tasks/t-1/report", { artifact: "y" });
    expect(again.status).toBe(409);
    expect(await again.json()).toMatchObject({ error: { code: "already-completed" } });
  });

  it("answers 400 for an empty artifact and 404 for an unknown task", async () => {
    await post("/api/requests", { text: "資料を集めて" });
    await post("/api/tasks/t-1/claim", {});
    const empty = await post("/api/tasks/t-1/report", { artifact: "  " });
    expect(empty.status).toBe(400);
    const missing = await post(
      "/api/tasks/missing/report",
      { artifact: "x" },
      executor("a", "missing"),
    );
    expect(missing.status).toBe(404);
  });

  it("answers 404 when claiming an unknown task", async () => {
    const response = await post("/api/tasks/missing/claim", {}, executor("a", "missing"));
    expect(response.status).toBe(404);
  });

  it("answers 400 with the error shape for an empty request", async () => {
    const response = await post("/api/requests", { text: "   " });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: { code: "invalid-request", message: "Request text is empty" },
    });
  });

  it("answers 400 for malformed JSON without leaking internals", async () => {
    const response = await post("/api/requests", "{not json");
    expect(response.status).toBe(400);
    const text = await response.text();
    expect(text).not.toMatch(/at .*\.(ts|js)/);
  });

  it("answers 413 when the body is larger than the limit", async () => {
    const response = await post("/api/requests", { text: "x".repeat(BODY_LIMIT_BYTES) });
    expect(response.status).toBe(413);
  });

  it("serves the web app and falls back to index.html for unknown paths", async () => {
    const response = await fetch(`${baseUrl}/some/page`);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("<html>entry</html>");
  });

  it("answers 404 rather than 500 for a malformed escape in the task id", async () => {
    const response = await post("/api/tasks/%E0%A4%A/claim", {});
    expect(response.status).toBe(404);
  });

  it("refuses a POST that is not JSON, so browsers cannot send it without a preflight", async () => {
    const response = await fetch(`${baseUrl}/api/requests`, {
      method: "POST",
      headers: { ...auth, "content-type": "text/plain" },
      body: JSON.stringify({ text: "外から" }),
    });
    expect(response.status).toBe(415);
  });

  it("refuses requests from another origin", async () => {
    const response = await fetch(`${baseUrl}/api/requests`, {
      method: "POST",
      headers: { ...auth, "content-type": "application/json", origin: "http://evil.example" },
      body: JSON.stringify({ text: "外から" }),
    });
    expect(response.status).toBe(403);
  });

  it("refuses requests whose Host header is not the server's own (DNS rebinding)", async () => {
    const response = await new Promise<number>((resolve, reject) => {
      const req = request(
        `${baseUrl}/api/work-board`,
        { headers: { host: "evil.example" } },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        },
      );
      req.on("error", reject);
      req.end();
    });
    expect(response).toBe(403);
  });

  it("does not serve files outside the web root", async () => {
    const encoded = await rawGet("/%2e%2e/secret.txt");
    expect(encoded.body).not.toContain("do not serve");
    const plain = await rawGet("/../secret.txt");
    expect(plain.body).not.toContain("do not serve");
  });
});

describe("escalations over HTTP", () => {
  const path = "/api/tasks/t-1/escalations";
  const decision = "/api/escalations/q-1/decision";
  const body = { question: " which? " };
  const answer = { judgment: "A", reason: "fast" };
  const list = async () =>
    escalationsResponse.parse(
      await (await fetch(`${baseUrl}/api/escalations`, { headers: auth })).json(),
    ).escalations;

  it("only accepts valid additions after a decision and keeps task context local", async () => {
    const url = "/api/escalations/q-1/context";
    const entry = { layer: "one-off", text: " note " };
    expect((await post(url, entry)).status).toBe(404);
    await post("/api/requests", { text: "compare\noptions" });
    await post("/api/tasks/t-1/claim", {});
    await post(path, { ...body, question: "which\r\none?" });
    const refused = await post(url, entry);
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ error: { code: "decision-not-recorded" } });
    await post(decision, { judgment: "pick\nA", reason: "very\rfast" });
    for (const invalid of [{ layer: "../x" }, { text: " " }, { text: "x".repeat(20_001) }]) {
      expect((await post(url, { ...entry, ...invalid })).status).toBe(400);
    }
    const saved = await post(url, entry);
    expect(saved.status).toBe(201);
    const local: unknown = await saved.json();
    expect(local).toMatchObject({ text: "note", placement: "kept-with-task", owner: "task" });
    expect(local).not.toHaveProperty("location");
    const root = join(webRoot, "..");
    expect(existsSync(join(root, "organization"))).toBe(false);
    expect(existsSync(join(root, "owner"))).toBe(false);

    for (const layer of ["purpose-context", "situational-way-of-thinking"]) {
      expect((await post(url, { ...entry, layer })).status).toBe(201);
    }
    const result = await fetch(`${baseUrl}/api/context-additions`, { headers: auth });
    const rows = contextAdditionsResponse.parse(await result.json()).contextAdditions;
    const appended = "## 2026-12-14T00:00:00.000Z\n\nnote\n\n";
    expect(rows).toMatchObject([
      { placement: "awaiting-owner-review", appended },
      { placement: "applied" },
      local,
    ]);
    const heading = "## Decision q-1 (2026-12-14T00:00:00.000Z)\n\n";
    const org = readFileSync(join(root, "organization", "purpose-context.md"), "utf8");
    const provenance = [
      "- 依頼: compare options",
      "- 判断が要ったこと: which one?",
      "- 判断: pick A",
      "- 理由: very fast",
    ];
    expect(org).toBe(`${heading}${provenance.join("\n")}\n\nnote\n\n`);
    const owner = join(root, "owner", "situational-way-of-thinking.md");
    expect(readFileSync(owner, "utf8")).toBe(appended);
  });

  it("requires an active claim by the requesting agent", async () => {
    expect((await post(path, body)).status).toBe(404);
    await post("/api/requests", { text: "compare" });
    for (const code of ["not-claimed", "claimed-by-another-agent", "already-completed"]) {
      const result = await post(path, body);
      expect(result.status).toBe(409);
      expect(await result.json()).toMatchObject({ error: { code } });
      if (code === "not-claimed") await post("/api/tasks/t-1/claim", {}, executor("b"));
      if (code === "claimed-by-another-agent") {
        await post("/api/tasks/t-1/report", { artifact: "done" }, executor("b"));
      }
    }
    expect(await list()).toEqual([]);
  });

  it("lists open questions first and records the owner's answer once", async () => {
    expect((await post(decision, answer)).status).toBe(404);
    await post("/api/requests", { text: "compare" });
    await post("/api/tasks/t-1/claim", {});
    expect((await post(path, { ...body, question: " " })).status).toBe(400);
    const result = await post(path, body);
    expect(result.status).toBe(201);
    expect(await result.json()).toEqual({ escalationId: "q-1" });
    await post(path, body);
    expect((await post(decision, { ...answer, reason: "" })).status).toBe(400);
    expect((await post(decision, { ...answer, judgment: "" })).status).toBe(400);
    const response = await post(decision, answer);
    expect(response.status).toBe(200);
    const rows = await list();
    expect(rows).toMatchObject([
      { id: "q-2", state: "open", taskRequest: "compare", question: "which?", raisedBy: "agent-a" },
      { id: "q-1", state: "answered", ...answer },
    ]);
    expect(await response.json()).toEqual(rows[1]);
    const again = await post(decision, answer);
    expect(again.status).toBe(409);
    expect(await again.json()).toMatchObject({ error: { code: "already-answered" } });
  });
});
