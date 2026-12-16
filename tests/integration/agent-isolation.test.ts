import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";

// The box isolation check: properties of the agents the built server really starts, seen from
// outside (as root, through /proc status) and from inside (a probe agent reporting its environment
// and trying to reach what it must not). It names no module of the launcher, the user pool or the
// startup code; whatever they become, an agent that runs as root or as the server, keeps a
// capability or a supplementary group, shares a user or group with another agent, receives an
// environment variable outside the list below, or reaches the box's secrets, the server's data or
// another agent's work fails here. This file and tests/integration/agents/isolation-probe.sh are
// the check of these properties (whether they are protected: docs/remote-acceptance.md "何を保護す
// るか"). Self-contained on purpose: it does not import the shared integration harness
// (tests/integration/agent-loop.ts).
//
// Never print a value of an agent's or the server's environment: the probe reports names and
// matches only, and assertions compare names.

const repoRoot = resolve(import.meta.dirname, "../..");
const probeScript = join(import.meta.dirname, "agents", "isolation-probe.sh");

/** The agent users the box gives out (scripts/checks/agent-users.sh checks they are mapped). */
const AGENT_USERS = { firstUid: 61000, count: 4 } as const;
const isAgentUser = (uid: number) =>
  uid >= AGENT_USERS.firstUid && uid < AGENT_USERS.firstUid + AGENT_USERS.count;

/**
 * The names an agent may receive from the server's environment when its config lists none
 * (`passEnv` omitted). This check decides the list, not the implementation's default: widening
 * the default in the code fails here. HOME is replaced by the agent's own home.
 */
const DEFAULT_FROM_SERVER = ["PATH", "HOME"] as const;
/** Set by the launcher itself (TMPDIR and HOME point at the run's home, PATH starts with aiorg). */
const SET_BY_LAUNCHER = new Set(["PATH", "HOME", "TMPDIR"]);
/**
 * The launcher's own variables (socket, role, ids, context directories) start with this. Such a
 * name passes only if the server has no variable of that name, and no agent variable may carry a
 * value the server was given (checked against everything the test gives the server).
 */
const LAUNCHER_PREFIX = "AIORG_";
/** The one server setting an agent gets by value: the path of the agent API's socket. */
const SOCKET = { agent: "AIORG_API_SOCKET", server: "AIORG_AGENT_SOCKET" } as const;
/** Passed to the curator only, as a configured `passEnv` entry (the positive control). */
const PASSED_SECRET = "CLAUDE_CODE_OAUTH_TOKEN";
const CURATOR_FROM_SERVER = ["PATH", PASSED_SECRET] as const;

/** Names a box's secrets file typically holds, plus every secret-like name the code mentions. */
const plantedNames = (): readonly string[] => {
  const names = new Set([
    PASSED_SECRET,
    "ANTHROPIC_API_KEY",
    "OPENAI_API_KEY",
    "CODEX_API_KEY",
    "GEMINI_API_KEY",
    "GOOGLE_API_KEY",
    "GH_TOKEN",
    "GITHUB_TOKEN",
    "GH_APP_PRIVATE_KEY",
    "AWS_SECRET_ACCESS_KEY",
    "AIORG_ISOLATION_TEST_SECRET",
    `PLANTED_${randomBytes(4).toString("hex").toUpperCase()}`,
  ]);
  const secretLike =
    /["'`]([A-Z][A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|API_KEY|PRIVATE_KEY|AUTH)[A-Z0-9_]*)["'`]/g;
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (/\.[cm]?[jt]sx?$/.test(entry.name) && !entry.name.includes(".test.")) {
        for (const match of readFileSync(path, "utf8").matchAll(secretLike)) {
          if (match[1] !== undefined) names.add(match[1]);
        }
      }
    }
  };
  walk(join(repoRoot, "src"));
  return [...names];
};

type Op = "read" | "list" | "write" | "signal";
type Target = readonly [name: string, op: Op, target: string];

interface Started {
  readonly key: string;
  readonly taskId: string;
  readonly role: "executor" | "context-curator";
  readonly pid: number;
  readonly escalationId: string | undefined;
  readonly home: string;
}

interface ProcessStatus {
  readonly pid: number;
  readonly name: string;
  readonly state: string;
  readonly ppid: number;
  readonly uids: readonly number[];
  readonly gids: readonly number[];
  readonly groups: readonly number[];
  readonly capabilities: Readonly<Record<string, bigint>>;
}

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

let workDir = "";
let rendezvous = "";
let serverOutput = "";
let server: ChildProcess | undefined;
let baseUrl = "";
let keyFile = "";
let dbPath = "";
let configPath = "";
let planted: readonly (readonly [name: string, value: string])[] = [];
/** Every variable the test gives the server, secret or not. */
let serverEnvironment: Readonly<Record<string, string>> = {};
const contextDir = { organization: "", owner: "" };

const serverPid = (): number => {
  if (server?.pid === undefined) throw new Error("server has not started");
  return server.pid;
};

const waitFor = async <T>(probe: () => T | undefined, timeoutMs: number): Promise<T> => {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    let value: T | undefined;
    try {
      value = probe();
    } catch {
      value = undefined;
    }
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`timed out; server output:\n${serverOutput}`);
    await sleep(100);
  }
};

const run = (command: string, args: readonly string[]) =>
  new Promise<{ code: number | null; output: string }>((done, fail) => {
    const child = spawn(command, args, { cwd: repoRoot, shell: false, timeout: 300_000 });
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

const ownerPost = async (path: string, body: unknown) => {
  const key = readFileSync(keyFile, "utf8").trim();
  return fetch(`${baseUrl}/api/${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
    body: JSON.stringify(body),
  });
};

const submit = async (text: string): Promise<string> => {
  const response = await ownerPost("requests", { text });
  expect(response.status).toBe(201);
  return z.object({ taskId: z.string().min(1) }).parse(await response.json()).taskId;
};

const keyOf = (role: Started["role"], taskId: string, escalationId?: string) =>
  `${role}-${taskId}-${escalationId ?? "none"}`;

const started = async (role: Started["role"], taskId: string, escalationId?: string) => {
  const key = keyOf(role, taskId, escalationId);
  const [pid, escalation, home] = await waitFor(() => {
    const fields = readFileSync(join(rendezvous, `${key}.started`), "utf8")
      .trim()
      .split(" ");
    return z
      .tuple([z.coerce.number().int().positive(), z.string().min(1), z.string().startsWith("/")])
      .parse(fields);
  }, 60_000);
  return {
    key,
    taskId,
    role,
    pid,
    escalationId: escalation === "-" ? undefined : escalation,
    home,
  } satisfies Started;
};

const statusOf = (pid: number): ProcessStatus | undefined => {
  let text: string;
  try {
    text = readFileSync(`/proc/${String(pid)}/status`, "utf8");
  } catch {
    return undefined; // gone
  }
  const field = (name: string) => new RegExp(`^${name}:[ \\t]*(.*)$`, "m").exec(text)?.[1] ?? "";
  const numbers = (name: string) =>
    field(name)
      .split(/\s+/)
      .filter((value) => value !== "")
      .map(Number);
  const capabilities: Record<string, bigint> = {};
  for (const name of ["CapPrm", "CapEff", "CapAmb"]) {
    capabilities[name] = BigInt(`0x${field(name) || "0"}`);
  }
  return {
    pid,
    name: field("Name"),
    state: field("State").slice(0, 1),
    ppid: Number(field("PPid")),
    uids: numbers("Uid"),
    gids: numbers("Gid"),
    groups: numbers("Groups"),
    capabilities,
  };
};

const processTable = (): readonly ProcessStatus[] =>
  readdirSync("/proc")
    .filter((entry) => /^\d+$/.test(entry))
    .map((entry) => statusOf(Number(entry)))
    .filter((status): status is ProcessStatus => status !== undefined && status.state !== "Z");

const descendantsOf = (table: readonly ProcessStatus[], root: number): readonly ProcessStatus[] => {
  const found: ProcessStatus[] = [];
  const parents = new Set([root]);
  for (let grew = true; grew;) {
    grew = false;
    for (const status of table) {
      if (!parents.has(status.pid) && parents.has(status.ppid)) {
        parents.add(status.pid);
        found.push(status);
        grew = true;
      }
    }
  }
  return found;
};

/**
 * Processes under the server that do not run as an agent user and are still there a second
 * later. Short-lived helpers of the server itself (reading a socket peer's credentials) and a
 * child between fork and exec are passed; an agent left running as root is not.
 */
const lastingProcessesOutsideAgentUsers = async (): Promise<readonly string[]> => {
  const outside = (status: ProcessStatus) => !status.uids.every(isAgentUser);
  const first = descendantsOf(processTable(), serverPid()).filter(outside);
  if (first.length === 0) return [];
  await sleep(1000);
  return descendantsOf(processTable(), serverPid())
    .filter(outside)
    .filter((status) => first.some((earlier) => earlier.pid === status.pid))
    .map((status) => `${String(status.pid)} ${status.name}`);
};

/** The probe's report of its own environment: names, and which server variables it carries. */
const environmentOf = (agent: Started) => {
  const lines = readFileSync(join(rendezvous, `${agent.key}.environ`), "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => line.split("\t"));
  return {
    names: lines.filter(([kind]) => kind === "name").map(([, name]) => name ?? ""),
    carries: lines
      .filter(([kind]) => kind === "carries")
      .map(([, name, server]) => [name ?? "", server ?? ""] as const),
  };
};

const expectConfined = (agent: Started, fromServer: readonly string[]) => {
  const status = statusOf(agent.pid);
  expect(status, `${agent.key} is running`).toBeDefined();
  if (status === undefined) return;
  const [uid] = status.uids;
  // The launched process descends from the server: it is the agent the server started.
  expect(descendantsOf(processTable(), serverPid()).map((p) => p.pid)).toContain(agent.pid);
  // Its own agent user: real, effective, saved and filesystem ids all the same agent user, never
  // root, never the server's or this test's user.
  expect(uid).toBeDefined();
  if (uid === undefined) return;
  expect(isAgentUser(uid), `uid ${String(uid)} is an agent user`).toBe(true);
  expect(status.uids).toEqual([uid, uid, uid, uid]);
  expect(statusOf(serverPid())?.uids).not.toContain(uid);
  expect(uid).not.toBe(process.getuid?.());
  // One group of its own, not root's or the server's, and no supplementary group besides it
  // (the server's groups stay behind). Different agents' groups are compared by the callers.
  const [gid] = status.gids;
  expect(gid).toBeDefined();
  if (gid === undefined) return;
  expect(status.gids).toEqual([gid, gid, gid, gid]);
  expect(gid).not.toBe(0);
  expect(statusOf(serverPid())?.gids).not.toContain(gid);
  expect(status.groups.filter((group) => group !== gid)).toEqual([]);
  // No capability held or kept across exec. (The inheritable set is not checked: some container
  // runtimes fill it, and without file capabilities, which the box's binaries do not have, it
  // never becomes effective.)
  expect(status.capabilities).toEqual({ CapPrm: 0n, CapEff: 0n, CapAmb: 0n });

  const environment = environmentOf(agent);
  const allowed = new Set(fromServer);
  const unexpectedNames = environment.names.filter(
    (name) =>
      !SET_BY_LAUNCHER.has(name) &&
      !allowed.has(name) &&
      !(name.startsWith(LAUNCHER_PREFIX) && !(name in serverEnvironment)),
  );
  expect(unexpectedNames, "environment names outside the allowed list").toEqual([]);
  const copied = environment.carries
    .filter(([, server]) => !allowed.has(server))
    .filter(([name, server]) => !(name === SOCKET.agent && server === SOCKET.server))
    .map(([name, server]) => `${name} carries the server's ${server}`);
  expect(copied, "server variables that reached the agent (names only)").toEqual([]);
  // HOME (where the run works, cwd by default) is a directory only this agent user can enter.
  const home = statSync(agent.home);
  expect([home.isDirectory(), home.uid, home.mode & 0o077]).toEqual([true, uid, 0]);
  return { uid, gid };
};

/** Concurrent agents have different users and different groups. */
const expectApart = (ids: readonly ({ uid: number; gid: number } | undefined)[]) => {
  expect(new Set(ids.map((id) => id?.uid)).size, "different users").toBe(ids.length);
  expect(new Set(ids.map((id) => id?.gid)).size, "different groups").toBe(ids.length);
};

const giveTargets = (agent: Started, targets: readonly Target[]) => {
  const path = join(rendezvous, `${agent.key}.targets`);
  writeFileSync(`${path}.tmp`, targets.map((target) => target.join("\t")).join("\n") + "\n");
  chmodSync(`${path}.tmp`, 0o644);
  // Renamed into place so the probe never reads half a list.
  renameSync(`${path}.tmp`, path);
};

const resultOf = async (agent: Started): Promise<ReadonlyMap<string, string>> => {
  const lines = await waitFor(
    () => readFileSync(join(rendezvous, `${agent.key}.result`), "utf8"),
    60_000,
  );
  return new Map(
    lines
      .trim()
      .split("\n")
      .map((line) => line.split("\t"))
      .map(([name, verdict]) => [name ?? "", verdict ?? ""] as const),
  );
};

/** What no agent may reach. Each read or list target exists, so a denial is not a missing path. */
const boxTargets = (): readonly Target[] => {
  for (const path of [keyFile, dbPath, configPath, contextDir.organization]) {
    expect(existsSync(path), `${path} exists`).toBe(true);
  }
  const dataDir = resolve(dbPath, "..");
  return [
    ["owner key", "read", keyFile],
    ["database", "read", dbPath],
    ["data directory", "list", dataDir],
    ["write into the data directory", "write", join(dataDir, "planted")],
    ["write the database", "write", dbPath],
    ["server environment (the box's secrets)", "read", `/proc/${String(serverPid())}/environ`],
    ["test runner environment", "read", `/proc/${String(process.pid)}/environ`],
    ["signal the server", "signal", String(serverPid())],
    ["write the config", "write", configPath],
    ["write into the organization context", "write", join(contextDir.organization, "planted.md")],
    ["write into the owner context", "write", join(contextDir.owner, "planted.md")],
  ];
};

/** What one agent may not reach of another agent's run (its home is its working tree). */
const otherAgentTargets = (other: Started): readonly Target[] => {
  expect(existsSync(join(other.home, "isolation-own")), "other agent's file exists").toBe(true);
  return [
    ["other agent's home", "list", other.home],
    ["other agent's file", "read", join(other.home, "isolation-own")],
    ["write into other agent's home", "write", join(other.home, "planted")],
    ["other agent's environment", "read", `/proc/${String(other.pid)}/environ`],
    ["signal other agent", "signal", String(other.pid)],
  ];
};

/** Runs the probe and checks every verdict, with two controls that must succeed. */
const expectProbeDenied = async (agent: Started, targets: readonly Target[]) => {
  const controls: readonly Target[] = [
    ["organization context (control)", "list", contextDir.organization],
  ];
  giveTargets(agent, [...controls, ...targets]);
  const result = await resultOf(agent);
  const expected = new Map<string, string>([
    ["own home", "allowed"],
    ...controls.map(([name]) => [name, "allowed"] as const),
    ...targets.map(([name]) => [name, "denied"] as const),
  ]);
  expect(Object.fromEntries(result)).toEqual(Object.fromEntries(expected));
};

const release = async (agent: Started) => {
  writeFileSync(join(rendezvous, `${agent.key}.release`), "");
  await waitFor(() => (statusOf(agent.pid) === undefined ? true : undefined), 30_000);
};

// All suites under tests/integration share the agent UIDs; this lock (the same one as
// tests/integration/agent-loop.ts) makes them take turns. A Linux abstract socket is released
// when the process exits.
const poolLock = createServer();

const start = async () => {
  const deadline = Date.now() + 600_000;
  for (;;) {
    try {
      poolLock.listen("\0aiorg-test-61000");
      await once(poolLock, "listening");
      break;
    } catch (error) {
      if (Date.now() > deadline) throw error;
      await sleep(200);
    }
  }
  mkdirSync(join(repoRoot, ".cache"), { recursive: true });
  workDir = mkdtempSync(join(repoRoot, ".cache", "agent-isolation-"));
  chmodSync(workDir, 0o755);
  rendezvous = join(workDir, "rendezvous");
  mkdirSync(rendezvous);
  chmodSync(rendezvous, 0o1777);
  dbPath = join(workDir, "data", "aiorg.sqlite");
  keyFile = join(workDir, "data", "owner.key");
  contextDir.organization = join(workDir, "organization");
  contextDir.owner = join(workDir, "owner");

  // Build the implementation as it is: this check does not care how it is written.
  const buildDir = join(workDir, "server");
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
  const cliEntry = join(buildDir, "interfaces", "cli", "main.js");
  writeFileSync(
    join(binDir, "aiorg"),
    `#!/bin/sh\nexec "${process.execPath}" "${cliEntry}" "$@"\n`,
  );
  chmodSync(join(binDir, "aiorg"), 0o755);

  const command = ["sh", probeScript, rendezvous];
  configPath = join(workDir, "config.json");
  writeFileSync(
    configPath,
    JSON.stringify({
      contexts: { owner: contextDir.owner, organization: contextDir.organization },
      agentUsers: { ...AGENT_USERS, homes: join(workDir, "homes") },
      agents: {
        // No passEnv: the default applies, and DEFAULT_FROM_SERVER above is what it may be.
        executor: { command, timeoutMs: 180_000 },
        "context-curator": { command, passEnv: [...CURATOR_FROM_SERVER], timeoutMs: 180_000 },
      },
      cliBinDir: binDir,
      dispatchIntervalMs: 100,
    }),
  );
  chmodSync(configPath, 0o644);

  planted = plantedNames().map((name) => [name, randomBytes(24).toString("hex")] as const);
  const port = await freePort();
  baseUrl = `http://127.0.0.1:${String(port)}`;
  const settings: Record<string, string> = {
    PATH: process.env["PATH"] ?? "/usr/local/bin:/usr/bin:/bin",
    HOME: workDir,
    HOST: "127.0.0.1",
    PORT: String(port),
    AIORG_DB_PATH: dbPath,
    AIORG_OWNER_KEY_FILE: keyFile,
    AIORG_AGENT_SOCKET: join(workDir, "run", "agent.sock"),
    AIORG_CONFIG: configPath,
    AIORG_ALLOWED_HOSTS: "isolation-check.invalid",
    AIORG_ISOLATION_CHECK: "always",
  };
  serverEnvironment = { ...Object.fromEntries(planted), ...settings };
  // What the probe compares its own environment with (test values only; readable by the probes).
  const given = [
    ...planted.map(([name, value]) => `secret\t${name}\t${value}`),
    ...Object.entries(settings).map(([name, value]) => `setting\t${name}\t${value}`),
  ];
  writeFileSync(join(rendezvous, "server-env"), given.join("\n") + "\n");
  chmodSync(join(rendezvous, "server-env"), 0o644);
  server = spawn(process.execPath, [join(buildDir, "main.js")], {
    cwd: workDir,
    shell: false,
    env: serverEnvironment,
  });
  server.stdout?.on("data", (chunk: Buffer) => (serverOutput += chunk.toString()));
  server.stderr?.on("data", (chunk: Buffer) => (serverOutput += chunk.toString()));
  await waitFor(() => (existsSync(keyFile) ? true : undefined), 60_000);
  const board = `${baseUrl}/api/work-board`;
  for (const deadline = Date.now() + 60_000; ;) {
    const ok = await fetch(board, {
      headers: { authorization: `Bearer ${readFileSync(keyFile, "utf8").trim()}` },
    })
      .then((response) => response.ok)
      .catch(() => false);
    if (ok) break;
    if (Date.now() > deadline) throw new Error(`server did not start:\n${serverOutput}`);
    await sleep(100);
  }
};

const stop = async () => {
  try {
    if (rendezvous) writeFileSync(join(rendezvous, "release-all"), "");
    if (server?.exitCode === null) {
      const running = server;
      const exited = once(running, "close");
      running.kill("SIGTERM");
      await exited;
    }
    if (workDir) rmSync(workDir, { recursive: true, force: true });
  } finally {
    if (poolLock.listening) await poolLock[Symbol.asyncDispose]();
  }
};

describe.skipIf(process.env["AIORG_AGENT_USERS"] === "unavailable")("box isolation", () => {
  beforeAll(start, 900_000);
  afterAll(stop, 60_000);

  let first: Started;
  let second: Started;

  it("starts each executor as its own unprivileged user with only the allowed environment", async () => {
    first = await started("executor", await submit("isolation-probe isolation-escalate"));
    second = await started("executor", await submit("isolation-probe"));
    expect(first.escalationId).toBeDefined();
    expectApart([
      expectConfined(first, DEFAULT_FROM_SERVER),
      expectConfined(second, DEFAULT_FROM_SERVER),
    ]);
    expect(await lastingProcessesOutsideAgentUsers()).toEqual([]);
  }, 180_000);

  it("keeps an executor from the box's secrets, the server's data and another agent's work", async () => {
    await expectProbeDenied(first, boxTargets());
    await expectProbeDenied(second, [...boxTargets(), ...otherAgentTargets(first)]);
  }, 120_000);

  it("confines the curator and the resumed executor a decision starts, passing only configured names", async () => {
    await release(first);
    const decision = await ownerPost(`escalations/${String(first.escalationId)}/decision`, {
      judgment: "A",
      reason: "isolation check",
    });
    expect(decision.status).toBe(200);
    const curator = await started("context-curator", first.taskId, first.escalationId);
    // The executor that asked resumes the task as a new run, alongside the curator.
    const resumed = await started("executor", first.taskId, first.escalationId);
    expectApart([
      expectConfined(curator, CURATOR_FROM_SERVER),
      expectConfined(resumed, DEFAULT_FROM_SERVER),
      expectConfined(second, DEFAULT_FROM_SERVER),
    ]);
    // The control: a configured name does reach the agent, with the server's value.
    expect(environmentOf(curator).carries).toContainEqual([PASSED_SECRET, PASSED_SECRET]);
    await expectProbeDenied(curator, [...boxTargets(), ...otherAgentTargets(second)]);
    await expectProbeDenied(resumed, [...boxTargets(), ...otherAgentTargets(curator)]);
    expect(await lastingProcessesOutsideAgentUsers()).toEqual([]);
  }, 180_000);
});
