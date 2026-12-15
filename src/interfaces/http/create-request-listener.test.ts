import { contextAdditionsResponse } from "../../contract/context-additions.js";
import { fileContextStore } from "../../infrastructure/context/file-context-store.js";
import { randomContextAdditionIdIssuer } from "../../infrastructure/ids/random-id-issuers.js";
import { sqliteContextAdditionRepository } from "../../infrastructure/sqlite/sqlite-context-addition-repository.js";
import { sqliteEscalationRepository } from "../../infrastructure/sqlite/sqlite-escalation-repository.js";
import { escalationsResponse } from "../../contract/escalations.js";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { workBoardResponse } from "../../contract/work-board.js";
import type { EscalationId, OrganizationId, TaskId } from "../../domain/ids.js";
import type { EventId } from "../../domain/organization-event.js";
import { openDatabase } from "../../infrastructure/sqlite/open-database.js";
import { sqliteTaskRepository } from "../../infrastructure/sqlite/sqlite-task-repository.js";
import { createRequestListener } from "./create-request-listener.js";
import { BODY_LIMIT_BYTES } from "./read-json-body.js";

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
  server = createServer(
    createRequestListener({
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
      organizationId: "org" as OrganizationId,
      allowedHosts,
      webRoot,
      reportError: () => undefined,
    }),
  );
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  allowedHosts.push(`127.0.0.1:${String(port)}`);
  baseUrl = `http://127.0.0.1:${String(port)}`;
});

afterEach(async () => {
  await new Promise<void>((resolve) =>
    server.close(() => {
      resolve();
    }),
  );
  rmSync(join(webRoot, ".."), { recursive: true, force: true });
});

const post = (path: string, body: unknown) =>
  fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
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

    const board = workBoardResponse.parse(await (await fetch(`${baseUrl}/api/work-board`)).json());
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
    const claimed = await post("/api/tasks/t-1/claim", { agentId: "agent-a" });
    expect(claimed.status).toBe(200);
    const board = workBoardResponse.parse(await (await fetch(`${baseUrl}/api/work-board`)).json());
    expect(board.tasks[0]).toMatchObject({ state: "claimed", claimedBy: "agent-a" });
  });

  it("answers 409 when a second agent claims the same task", async () => {
    await post("/api/requests", { text: "資料を集めて" });
    await post("/api/tasks/t-1/claim", { agentId: "agent-a" });
    const second = await post("/api/tasks/t-1/claim", { agentId: "agent-b" });
    expect(second.status).toBe(409);
    expect(await second.json()).toMatchObject({ error: { code: "already-claimed" } });
  });

  it("shows the artifact once the claiming agent reports the result", async () => {
    await post("/api/requests", { text: "資料を集めて" });
    await post("/api/tasks/t-1/claim", { agentId: "agent-a" });
    const reported = await post("/api/tasks/t-1/report", {
      agentId: "agent-a",
      artifact: "集めた資料の一覧",
    });
    expect(reported.status).toBe(200);
    const board = workBoardResponse.parse(await (await fetch(`${baseUrl}/api/work-board`)).json());
    expect(board.tasks[0]).toMatchObject({
      state: "completed",
      claimedBy: "agent-a",
      artifact: "集めた資料の一覧",
      completedAt: "2026-12-14T00:00:00.000Z",
    });
  });

  it("answers 409 not-claimed when reporting a task nobody claimed", async () => {
    await post("/api/requests", { text: "資料を集めて" });
    const response = await post("/api/tasks/t-1/report", { agentId: "agent-a", artifact: "x" });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { code: "not-claimed" } });
  });

  it("answers 409 when another agent reports the result of a claimed task", async () => {
    await post("/api/requests", { text: "資料を集めて" });
    await post("/api/tasks/t-1/claim", { agentId: "agent-a" });
    const response = await post("/api/tasks/t-1/report", { agentId: "agent-b", artifact: "x" });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { code: "claimed-by-another-agent" } });
  });

  it("answers 409 when the result is reported twice", async () => {
    await post("/api/requests", { text: "資料を集めて" });
    await post("/api/tasks/t-1/claim", { agentId: "agent-a" });
    await post("/api/tasks/t-1/report", { agentId: "agent-a", artifact: "x" });
    const again = await post("/api/tasks/t-1/report", { agentId: "agent-a", artifact: "y" });
    expect(again.status).toBe(409);
    expect(await again.json()).toMatchObject({ error: { code: "already-completed" } });
  });

  it("answers 400 for an empty artifact and 404 for an unknown task", async () => {
    await post("/api/requests", { text: "資料を集めて" });
    await post("/api/tasks/t-1/claim", { agentId: "agent-a" });
    const empty = await post("/api/tasks/t-1/report", { agentId: "agent-a", artifact: "  " });
    expect(empty.status).toBe(400);
    const missing = await post("/api/tasks/missing/report", { agentId: "agent-a", artifact: "x" });
    expect(missing.status).toBe(404);
  });

  it("answers 404 when claiming an unknown task", async () => {
    const response = await post("/api/tasks/missing/claim", { agentId: "agent-a" });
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
    const response = await post("/api/tasks/%E0%A4%A/claim", { agentId: "agent-a" });
    expect(response.status).toBe(404);
  });

  it("refuses a POST that is not JSON, so browsers cannot send it without a preflight", async () => {
    const response = await fetch(`${baseUrl}/api/requests`, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: JSON.stringify({ text: "外から" }),
    });
    expect(response.status).toBe(415);
  });

  it("refuses requests from another origin", async () => {
    const response = await fetch(`${baseUrl}/api/requests`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: "http://evil.example" },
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
  const body = { agentId: "a", question: " which? " };
  const answer = { judgment: "A", reason: "fast" };
  const list = async () =>
    escalationsResponse.parse(await (await fetch(`${baseUrl}/api/escalations`)).json()).escalations;

  it("only accepts valid additions after a decision and keeps task context local", async () => {
    const url = "/api/escalations/q-1/context";
    const entry = { agentId: "c", layer: "one-off", text: " note " };
    expect((await post(url, entry)).status).toBe(404);
    await post("/api/requests", { text: "compare\noptions" });
    await post("/api/tasks/t-1/claim", { agentId: "a" });
    await post(path, { ...body, question: "which\r\none?" });
    const refused = await post(url, entry);
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ error: { code: "decision-not-recorded" } });
    await post(decision, { judgment: "pick\nA", reason: "very\rfast" });
    for (const invalid of [
      { layer: "../x" },
      { text: " " },
      { text: "x".repeat(20_001) },
      { agentId: "/" },
    ]) {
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
    const result = await fetch(`${baseUrl}/api/context-additions`);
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
      if (code === "not-claimed") await post("/api/tasks/t-1/claim", { agentId: "b" });
      if (code === "claimed-by-another-agent") {
        await post("/api/tasks/t-1/report", { agentId: "b", artifact: "done" });
      }
    }
    expect(await list()).toEqual([]);
  });

  it("lists open questions first and records the owner's answer once", async () => {
    expect((await post(decision, answer)).status).toBe(404);
    await post("/api/requests", { text: "compare" });
    await post("/api/tasks/t-1/claim", { agentId: "a" });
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
      { id: "q-2", state: "open", taskRequest: "compare", question: "which?", raisedBy: "a" },
      { id: "q-1", state: "answered", ...answer },
    ]);
    expect(await response.json()).toEqual(rows[1]);
    const again = await post(decision, answer);
    expect(again.status).toBe(409);
    expect(await again.json()).toMatchObject({ error: { code: "already-answered" } });
  });
});
