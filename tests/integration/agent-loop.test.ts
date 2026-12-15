import { escalationsResponse } from "../../src/contract/escalations.js";
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { workBoardResponse, type WorkBoardTask } from "../../src/contract/work-board.js";

// End to end through real processes: the built server, its dispatcher, a fake executor agent
// started by the configured command, and the `aiorg` CLI the agent uses to claim and report.
// The fake agent differs from a real one (claude -p, codex exec -) only in the configured command.

const repoRoot = resolve(import.meta.dirname, "../..");
let workDir: string;
let buildDir: string;
let server: ChildProcess | undefined;
let serverOutput = "";
let baseUrl: string;
let cliPath: string;

const run = (command: string, args: readonly string[], env?: NodeJS.ProcessEnv) =>
  new Promise<{ code: number | null; output: string }>((done, fail) => {
    const child = spawn(command, args, { cwd: repoRoot, env: env ?? process.env, shell: false });
    let output = "";
    child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));
    child.on("error", fail);
    child.on("close", (code) => {
      done({ code, output });
    });
  });

const freePort = () =>
  new Promise<number>((done, fail) => {
    const probe = createServer();
    probe.on("error", fail);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      probe.close(() => {
        done(port);
      });
    });
  });

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

const fetchBoard = async (): Promise<readonly WorkBoardTask[]> =>
  workBoardResponse.parse(await (await fetch(`${baseUrl}/api/work-board`)).json()).tasks;

const waitFor = async <T>(probe: () => Promise<T | undefined>, timeoutMs: number): Promise<T> => {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe().catch(() => undefined);
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`timed out; server output:\n${serverOutput}`);
    await sleep(100);
  }
};

beforeAll(async () => {
  // The build must sit inside the repository so that it resolves node_modules and "type": "module".
  mkdirSync(join(repoRoot, ".cache"), { recursive: true });
  workDir = mkdtempSync(join(repoRoot, ".cache", "agent-loop-"));
  buildDir = join(workDir, "server");
  const tsc = join(repoRoot, "node_modules", "typescript", "bin", "tsc");
  const build = await run(process.execPath, [
    tsc,
    "-p",
    "tsconfig.build.json",
    "--outDir",
    buildDir,
  ]);
  if (build.code !== 0) throw new Error(`building the server failed:\n${build.output}`);

  const binDir = join(workDir, "bin");
  mkdirSync(binDir);
  cliPath = join(binDir, "aiorg");
  const cliEntry = join(buildDir, "interfaces", "cli", "main.js");
  writeFileSync(cliPath, `#!/bin/sh\nexec "${process.execPath}" "${cliEntry}" "$@"\n`);
  chmodSync(cliPath, 0o755);

  const configPath = join(workDir, "config.json");
  writeFileSync(
    configPath,
    JSON.stringify({
      agents: {
        executor: {
          command: ["sh", join(repoRoot, "scripts", "agents", "fake-executor.sh")],
          cwd: workDir,
          passEnv: ["PATH"],
          timeoutMs: 30_000,
        },
      },
      cliBinDir: binDir,
      dispatchIntervalMs: 100,
    }),
  );

  const port = await freePort();
  baseUrl = `http://127.0.0.1:${String(port)}`;
  server = spawn(process.execPath, [join(buildDir, "main.js")], {
    cwd: workDir,
    shell: false,
    env: {
      PATH: process.env["PATH"],
      HOST: "127.0.0.1",
      PORT: String(port),
      AIORG_DB_PATH: join(workDir, "data", "aiorg.sqlite"),
      AIORG_CONFIG: configPath,
    },
  });
  server.stdout?.on("data", (chunk: Buffer) => (serverOutput += chunk.toString()));
  server.stderr?.on("data", (chunk: Buffer) => (serverOutput += chunk.toString()));
  await waitFor(async () => (await fetch(`${baseUrl}/api/work-board`)).ok || undefined, 20_000);
}, 180_000);

afterAll(async () => {
  if (server?.exitCode === null) {
    const running = server;
    const exited = new Promise((done) => running.once("close", done));
    running.kill("SIGTERM");
    await exited;
  }
  rmSync(workDir, { recursive: true, force: true });
}, 30_000);

describe("agent loop through real processes", () => {
  it("escalates a multiline request through the CLI and records the decision", async () => {
    const text = "比較して\n判断: A or B";
    const headers = { "content-type": "application/json" };
    const created = await fetch(`${baseUrl}/api/requests`, {
      method: "POST",
      headers,
      body: JSON.stringify({ text }),
    });
    const { taskId } = (await created.json()) as { taskId: string };
    const find = async () => {
      const response = await fetch(`${baseUrl}/api/escalations`);
      const { escalations } = escalationsResponse.parse(await response.json());
      return escalations.find((item) => item.taskId === taskId);
    };
    const open = await waitFor(find, 20_000);
    expect(open).toMatchObject({
      state: "open",
      taskRequest: text,
      question: `依頼「${text}」をどう進めるかの判断`,
    });
    const answer = { judgment: "A", reason: "fast" };
    const response = await fetch(`${baseUrl}/api/escalations/${open.id}/decision`, {
      method: "POST",
      headers,
      body: JSON.stringify(answer),
    });
    expect(response.status).toBe(200);
    expect(await find()).toMatchObject({ ...answer, state: "answered" });
    expect((await fetchBoard()).find((t) => t.id === taskId)?.state).toBe("claimed");
  });

  let completed: Extract<WorkBoardTask, { state: "completed" }>;

  it("completes a request: the dispatcher starts the executor, which claims and reports via the CLI", async () => {
    const created = await fetch(`${baseUrl}/api/requests`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "資料を集めて" }),
    });
    expect(created.status).toBe(201);
    const { taskId } = (await created.json()) as { taskId: string };

    completed = await waitFor(async () => {
      const task = (await fetchBoard()).find((t) => t.id === taskId);
      return task?.state === "completed" ? task : undefined;
    }, 20_000);
    expect(completed.claimedBy).toMatch(/^executor-[0-9a-f]{8}$/);
    expect(completed.artifact).toBe(`fake executor finished: ${taskId}`);
  });

  it("refuses, with exit code 1, a second agent claiming the completed task through the CLI", async () => {
    const result = await run(cliPath, ["claim"], {
      PATH: process.env["PATH"],
      AIORG_API_URL: baseUrl,
      AIORG_TASK_ID: completed.id,
      AIORG_AGENT_ID: "executor-other",
    });
    expect(result.code).toBe(1);
    expect(result.output).toContain("already-claimed");
  });
});
