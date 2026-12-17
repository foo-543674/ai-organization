import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import { submitRequestResponse } from "../../src/contract/work-board.js";
import { probeAccess, runAs } from "../../src/infrastructure/agents/check-agent-isolation.js";
import {
  agentSuite,
  baseUrl,
  cliPath,
  dbPath,
  fetchBoard,
  keyFile,
  ownerFetch,
  rendezvous,
  run,
  serverPid,
  socketPath,
  waitFor,
  waitForFinish,
  workDir,
} from "./agent-loop.js";

const pending = new Set<string>();
const release = async (agentId: string) => {
  await writeFile(join(rendezvous, `release-${agentId}`), "");
  await waitForFinish(agentId);
  pending.delete(agentId);
};

const record = z.tuple([
  z.coerce.number().int().min(61000).max(61003),
  z.coerce.number().int().positive(),
  z.uuid(),
  z.string().min(1),
  z.uuid().optional(),
]);

const meet = async (taskId: string, escalationId?: string) => {
  const path = join(rendezvous, escalationId ?? taskId);
  const [uid, pid, task, agentId, escalation] = await waitFor(async () => {
    const fields = (await readFile(path, "utf8")).trim().split(" ");
    return record.parse([...fields.slice(0, 4), fields[4]]);
  }, 30_000);
  pending.add(agentId);
  expect(task).toBe(taskId);
  expect(escalation).toBe(escalationId);
  return { uid, pid, taskId, agentId };
};
type Agent = Awaited<ReturnType<typeof meet>>;

const post = (path: string, body: unknown) =>
  ownerFetch(`${baseUrl}/api/${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

const executor = async (text = "identity-probe") => {
  const response = await post("requests", { text });
  expect(response.status).toBe(201);
  return meet(submitRequestResponse.parse(await response.json()).taskId);
};

/** The run's home the launcher gives the agent as HOME (agentUsers.homes in agent-loop.ts). */
const homeOf = (user: Agent) => join(workDir, "homes", String(user.uid));

const cli = (user: Agent, args: string[], target = user, home = homeOf(user)) =>
  run(
    cliPath,
    args,
    {
      PATH: process.env["PATH"],
      HOME: home,
      AIORG_API_SOCKET: socketPath,
      AIORG_TASK_ID: target.taskId,
      AIORG_AGENT_ID: target.agentId,
    },
    user.uid,
  );

const raw = async (user: Agent, path: string, body: unknown, owner = false) => {
  const script = `
    const [socketPath, url, body] = process.argv.slice(1);
    const options = { method: "POST", headers: { "content-type": "application/json" } };
    if (socketPath) options.socketPath = socketPath;
    require("node:http").request(url, options, (res) => {
      console.log(res.statusCode);
      res.resume();
    }).end(body);
  `;
  const result = await run(
    process.execPath,
    ["-e", script, owner ? "" : socketPath, `${baseUrl}/api/${path}`, JSON.stringify(body)],
    {},
    user.uid,
  );
  expect(result.code).toBe(0);
  return Number(result.output);
};

const escalate = async (agent: Agent) => {
  expect((await cli(agent, ["claim"])).code).toBe(0);
  const result = await cli(agent, ["escalate", "--question", "which?"]);
  expect(result.code).toBe(0);
  return z.uuid().parse(result.output.trim());
};

const decision = { judgment: "A", reason: "faster" };
const answered = async () => {
  const agent = await executor();
  const id = await escalate(agent);
  await release(agent.agentId);
  expect((await post(`escalations/${id}/decision`, decision)).status).toBe(200);
  return { agent, id, curator: await meet(agent.taskId, id) };
};

const identityTests = () => {
  afterEach(async () => {
    await Promise.all([...pending].map(release));
  }, 45_000);

  it("agent A's user can claim, escalate and report its own tasks", async () => {
    const first = await executor();
    await escalate(first);
    const second = await executor();
    expect((await cli(second, ["claim"])).code).toBe(0);
    expect((await cli(second, ["report", "--artifact", "done"])).code).toBe(0);
    expect((await fetchBoard()).find((task) => task.id === second.taskId)).toMatchObject({
      state: "completed",
      claimedBy: second.agentId,
      artifact: "done",
    });
  }, 120_000);

  it("refuses B claiming, reporting or escalating A's task even with forged IDs", async () => {
    const a = await executor();
    const b = await executor();
    expect(b.uid).not.toBe(a.uid);
    const commands = [["claim"], ["report", "--artifact", "x"], ["escalate", "--question", "x"]];
    for (const args of commands) {
      const explicit = await cli(b, [...args, "--task", a.taskId]);
      const forged = await cli(b, args, a);
      for (const result of [explicit, forged]) {
        expect(result.code).toBe(1);
        expect(result.output).toContain("forbidden");
      }
    }
    const body = { agentId: a.agentId, question: "x", artifact: "x" };
    for (const action of ["claim", "report", "escalations"]) {
      expect(await raw(b, `tasks/${a.taskId}/${action}`, body)).toBe(403);
    }
    expect((await cli(a, ["claim"])).code).toBe(0);
  }, 120_000);

  it("reports a result file from A's own home, but B cannot submit A's file or the server's", async () => {
    const a = await executor();
    const b = await executor();
    // What the executor's Write tool would leave in its home (ADR 0005: headings are denied as
    // quoted arguments, so results go through a file).
    const file = join(homeOf(a), "artifact.md");
    const text = "# 見出し\n\n| a | b |\n|---|---|\n";
    const write = await run(
      process.execPath,
      ["-e", "require('node:fs').writeFileSync(process.argv[1], process.argv[2])", file, text],
      {},
      a.uid,
    );
    expect(write.code).toBe(0);
    // B's user can neither plant a file in A's home nor replace A's result.
    for (const target of [join(homeOf(a), "planted.md"), file]) {
      const planted = await run(
        process.execPath,
        ["-e", "require('node:fs').writeFileSync(process.argv[1], 'x')", target],
        {},
        b.uid,
      );
      expect(planted.code).not.toBe(0);
      expect(planted.output).toContain("EACCES");
    }
    expect((await cli(b, ["claim"])).code).toBe(0);
    // aiorg reads only a file directly in the agent's own private home, as the agent's own user.
    for (const path of [file, keyFile, dbPath]) {
      const stolen = await cli(b, ["report", "--artifact-file", path]);
      expect(stolen.code).toBe(2);
      expect(stolen.output).toContain("cannot read");
    }
    // Pointing HOME at A's home does not help: it is not B's directory.
    const borrowed = await cli(b, ["report", "--artifact-file", file], b, homeOf(a));
    expect(borrowed.code).toBe(2);
    expect(borrowed.output).toContain("HOME is not a private directory of this user");
    expect((await fetchBoard()).find((task) => task.id === b.taskId)?.state).toBe("claimed");
    expect((await cli(a, ["claim"])).code).toBe(0);
    expect((await cli(a, ["report", "--artifact-file", file])).code).toBe(0);
    expect((await fetchBoard()).find((task) => task.id === a.taskId)).toMatchObject({
      state: "completed",
      artifact: text.trim(),
    });
  }, 120_000);

  it("refuses B recording a decision or submitting a request on either listener", async () => {
    const id = await escalate(await executor());
    const b = await executor();
    for (const [path, body] of [
      [`escalations/${id}/decision`, decision],
      ["requests", { text: "forged" }],
    ] as const) {
      expect([403, 404]).toContain(await raw(b, path, body));
      expect(await raw(b, path, body, true)).toBe(401);
    }
  }, 120_000);

  it("allows the curator to add context only to the decision that started it", async () => {
    const other = await answered();
    const { curator, id } = await answered();
    const body = { layer: "purpose-context", text: "prefer speed" };
    expect(await raw(curator, `escalations/${other.id}/context`, body)).toBe(403);
    expect(await raw(curator, `escalations/${id}/context`, body)).toBe(201);
  }, 120_000);

  it("blocks B from reading A's and the server's environments, owner key or database", async () => {
    const a = await executor();
    const b = await executor();
    const steps = await probeAccess(
      { dbPath, keyFile, contexts: [join(workDir, "organization")], privateFiles: [] },
      a.pid,
      [serverPid(), 1],
      a.agentId,
      runAs(b.uid),
    );
    expect(steps.filter((step) => !step.passed)).toEqual([]);
    expect((await cli(a, ["claim"])).code).toBe(0);
  }, 120_000);

  it("refuses requests without the screen's key or with a wrong key", async () => {
    const url = `${baseUrl}/api/work-board`;
    expect((await fetch(url)).status).toBe(401);
    const headers = { authorization: `Bearer ${"x".repeat(43)}` };
    expect((await fetch(url, { headers })).status).toBe(401);
    expect((await ownerFetch(url)).status).toBe(200);
  }, 60_000);

  it("kills an escaped process before its uid can act as the next agent", async () => {
    const a = await executor("identity-probe escape-probe");
    const pid = await waitFor(async () => {
      const value = await readFile(join(rendezvous, "escaped"), "utf8");
      return z.coerce.number().int().positive().parse(value);
    }, 30_000);
    const live = async () => {
      try {
        // Container PID 1 may leave a dead child unreaped.
        const status = await readFile(`/proc/${String(pid)}/status`, "utf8");
        return !/^State:\s+Z/m.test(status);
      } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
        throw error;
      }
    };
    expect(await live()).toBe(true);
    await Promise.all([executor(), executor(), executor()]);
    await release(a.agentId);
    expect(await live()).toBe(false);
    const next = await executor();
    expect(next.uid).toBe(a.uid);
    expect((await cli(next, ["claim"])).code).toBe(0);
  }, 180_000);

  it("records the verified identity on every event", async () => {
    const { agent } = await answered();
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const rows = db
        .prepare(
          "SELECT kind, recorded_by_kind, recorded_by_agent, recorded_by_role " +
            "FROM events WHERE task_id = ? ORDER BY rowid",
        )
        .all(agent.taskId);
      const owner = { recorded_by_kind: "owner", recorded_by_agent: null, recorded_by_role: null };
      expect(rows).toEqual([
        { kind: "unclaimed-task-exists", ...owner },
        {
          kind: "escalation-raised",
          recorded_by_kind: "agent",
          recorded_by_agent: agent.agentId,
          recorded_by_role: "executor",
        },
        { kind: "decision-recorded", ...owner },
      ]);
    } finally {
      db.close();
    }
  }, 120_000);
};

agentSuite("verified agent identity", identityTests, true);
