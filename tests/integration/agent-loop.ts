import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe } from "vitest";
import { workBoardResponse, type WorkBoardTask } from "../../src/contract/work-board.js";
import {
  FAKE_APP_ID,
  FAKE_BUSINESS_TERM,
  FAKE_COMMENT_AUTHORS,
  FAKE_REPOSITORY,
  startFakeGitHub,
  type FakeGitHub,
} from "./fake-github.js";

// End to end through real processes: the built server, its dispatcher, a fake executor agent
// started by the configured command, and the `aiorg` CLI the agent uses to claim and report.
// The fake agent differs from a real one (claude -p, codex exec -) only in the configured command.

const repoRoot = resolve(import.meta.dirname, "../..");
export let workDir = "";
let buildDir: string;
let server: ChildProcess | undefined;
let serverOutput = "";

export function serverPid(): number {
  if (server?.pid === undefined) throw new Error("server has not started");
  return server.pid;
}

export let baseUrl: string;
export let cliPath: string;

export let socketPath: string;
export let dbPath: string;
export let keyFile: string;
export let rendezvous: string;
/** Where the server keeps each task's worktree of the fixture repository. */
export let worktreesDir: string;
/** The fixture repository the server clones and pushes the tasks' branches to. */
export let upstreamDir: string;
/** The GitHub API the server publishes through (ADR 0007). */
export let github: FakeGitHub | undefined;

/**
 * The fixture repository's CI. The workflow-probe's "other-job" variant rewrites the gates job's
 * step (agents/executor.sh); the release job, which gets secrets, stays as it is.
 */
export const FIXTURE_CI = [
  "on: push",
  "jobs:",
  "  gates:",
  "    runs-on: ubuntu-latest",
  "    steps:",
  "      - run: ./dev check push",
  "  release:",
  "    if: github.ref == 'refs/heads/main'",
  "    environment: production",
  "    runs-on: ubuntu-latest",
  "    steps:",
  "      - run: ./release",
  "        env:",
  "          TOKEN: ${{ secrets.RELEASE_TOKEN }}",
  "",
].join("\n");

export const run = (
  command: string,
  args: readonly string[],
  env?: NodeJS.ProcessEnv,
  uid?: number,
) =>
  new Promise<{ code: number | null; output: string }>((done, fail) => {
    const child = spawn(command, args, {
      cwd: repoRoot,
      env: env ?? process.env,
      ...(uid === undefined ? {} : { uid, gid: uid }),
      shell: false,
      timeout: 120_000,
    });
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

export const ownerFetch = async (url: string, init?: RequestInit) => {
  const headers = new Headers(init?.headers);
  headers.set("authorization", `Bearer ${(await readFile(keyFile, "utf8")).trim()}`);
  return fetch(url, { ...init, headers });
};

export const fetchBoard = async (): Promise<readonly WorkBoardTask[]> =>
  workBoardResponse.parse(await (await ownerFetch(`${baseUrl}/api/work-board`)).json()).tasks;

export const waitFor = async <T>(
  probe: () => Promise<T | undefined>,
  timeoutMs: number,
): Promise<T> => {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe().catch(() => undefined);
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`timed out; server output:\n${serverOutput}`);
    await sleep(100);
  }
};

// All three suites share the same numeric UIDs. A Linux abstract socket releases the lock
// automatically if a test process exits unexpectedly.
const poolLock = createServer();
const start = async (identity: boolean, autoMergeAllowed: boolean) => {
  await waitFor(async () => {
    poolLock.listen("\0aiorg-test-61000");
    await once(poolLock, "listening");
    return true;
  }, 300_000);
  // The build must sit inside the repository so that it resolves node_modules and "type": "module".
  mkdirSync(join(repoRoot, ".cache"), { recursive: true });
  workDir = mkdtempSync(join(repoRoot, ".cache", "agent-loop-"));
  chmodSync(workDir, 0o755);
  rendezvous = join(workDir, "rendezvous");
  mkdirSync(rendezvous);
  chmodSync(rendezvous, 0o1777);
  socketPath = join(workDir, "run", "agent.sock");
  dbPath = join(workDir, "data", "aiorg.sqlite");
  keyFile = join(workDir, "data", "owner.key");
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

  const agent = (role: string) => {
    const fake = join(repoRoot, "scripts", "agents", `fake-${role}.sh`);
    const probe = join(import.meta.dirname, "agents", `${role}.sh`);
    return {
      command: identity || role === "executor" ? ["sh", probe, fake] : ["sh", fake],
      cwd: workDir,
      passEnv: ["PATH"],
      timeoutMs: 180_000,
    };
  };
  // The Organization's code repository: a local upstream the server clones by file URL.
  const upstream = join(workDir, "upstream");
  upstreamDir = upstream;
  worktreesDir = join(workDir, "worktrees");
  const fixture = [
    ["init", "-q", "-b", "main", upstream],
    ["-C", upstream, "add", "README.md", ".github/workflows/ci.yml"],
    [
      "-C",
      upstream,
      "-c",
      "user.name=fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-q",
      "-m",
      "fixture",
    ],
  ];
  mkdirSync(upstream);
  writeFileSync(join(upstream, "README.md"), "# fixture\n");
  // Like the target repositories' CI: one job gets secrets on main only, one gets none (DR-0022).
  mkdirSync(join(upstream, ".github", "workflows"), { recursive: true });
  writeFileSync(join(upstream, ".github", "workflows", "ci.yml"), FIXTURE_CI);
  for (const args of fixture) {
    const step = await run("git", args, {
      PATH: process.env["PATH"],
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
    });
    if (step.code !== 0) throw new Error(`creating the fixture repository failed:\n${step.output}`);
  }

  // Publishing (ADR 0007): pushes go to the file upstream, the GitHub API is a fake in this
  // process, and the business-term list holds a made-up term. Whether the repository allows
  // auto-merge is GitHub's setting, which the server follows (ADR 0009).
  github = await startFakeGitHub(upstream, { autoMergeAllowed });
  const keyPath = join(workDir, "github-app.pem");
  writeFileSync(keyPath, github.privateKeyPem, { mode: 0o600 });
  const termsPath = join(workDir, "business-terms");
  writeFileSync(termsPath, `# test list\n${FAKE_BUSINESS_TERM}\n`, { mode: 0o600 });

  const configPath = join(workDir, "config.json");
  writeFileSync(
    configPath,
    JSON.stringify({
      contexts: { owner: "owner", organization: "organization" },
      agentUsers: { firstUid: 61000, count: 4, homes: join(workDir, "homes") },
      agents: { "context-curator": agent("context-curator"), executor: agent("executor") },
      cliBinDir: binDir,
      codeRepository: {
        url: `file://${upstream}`,
        clone: join(workDir, "code", "repo.git"),
        worktrees: worktreesDir,
        publish: {
          github: {
            repository: FAKE_REPOSITORY,
            appId: FAKE_APP_ID,
            privateKeyFile: keyPath,
            apiUrl: github.url,
          },
          author: { name: "aiorg test", email: "aiorg-test@example.invalid" },
          businessTermsFile: termsPath,
          commentAuthors: FAKE_COMMENT_AUTHORS,
          checksWaitMs: 20_000,
          checksPollMs: 200,
          pullRequestWatchMs: 300,
        },
      },
      dispatchIntervalMs: 100,
    }),
  );

  const port = await freePort();
  baseUrl = `http://127.0.0.1:${String(port)}`;
  serverEnv = {
    PATH: process.env["PATH"],
    HOST: "127.0.0.1",
    PORT: String(port),
    AIORG_DB_PATH: dbPath,
    AIORG_AGENT_SOCKET: socketPath,
    AIORG_CONFIG: configPath,
  };
  await startServer();
};

let serverEnv: NodeJS.ProcessEnv = {};

/** Starts the built server with the suite's environment and waits until it answers. */
const startServer = async () => {
  server = spawn(process.execPath, [join(buildDir, "main.js")], {
    cwd: workDir,
    shell: false,
    env: serverEnv,
  });
  server.stdout?.on("data", (chunk: Buffer) => (serverOutput += chunk.toString()));
  server.stderr?.on("data", (chunk: Buffer) => (serverOutput += chunk.toString()));
  const board = `${baseUrl}/api/work-board`;
  await waitFor(async () => (await ownerFetch(board)).ok || undefined, 30_000);
};

/**
 * Stops the server and starts it again on the same database, configuration and repositories,
 * as a new version of the box would (its start-up steps run again).
 */
export const restartServer = async () => {
  const running = server;
  if (running?.exitCode === null) {
    const exited = new Promise((done) => running.once("close", done));
    running.kill("SIGTERM");
    await exited;
  }
  await startServer();
};

/** The server's output so far (both streams). */
export const serverLog = (): string => serverOutput;

export const waitForFinish = (agentId: string) => {
  const message = ` ${agentId} on task `;
  return waitFor(() => Promise.resolve(serverOutput.includes(message) || undefined), 30_000);
};

const stop = async () => {
  try {
    if (server?.exitCode === null) {
      writeFileSync(join(rendezvous, "release-all"), "");
      const running = server;
      const exited = new Promise((done) => running.once("close", done));
      running.kill("SIGTERM");
      await exited;
    }
    await github?.close();
    if (workDir) rmSync(workDir, { recursive: true, force: true });
  } finally {
    if (poolLock.listening) await poolLock[Symbol.asyncDispose]();
  }
};

export const agentSuite = (
  name: string,
  tests: () => void,
  identity = false,
  /** Whether the fake repository allows auto-merge (ADR 0009). */
  autoMergeAllowed = true,
) => {
  describe.skipIf(process.env["AIORG_AGENT_USERS"] === "unavailable")(name, () => {
    beforeAll(() => start(identity, autoMergeAllowed), 480_000);
    afterAll(stop, 30_000);
    tests();
  });
};
