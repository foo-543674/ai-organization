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
import {
  environmentProblems,
  gitDirProblems,
  loadAgentPolicy,
  passEnvProblems,
  trapFileProblems,
  type PlantingRun,
} from "../agent-policy.js";

// The box isolation check: properties of the agents the built server really starts, seen from
// outside (as root, through /proc status) and from inside (a probe agent reporting its environment
// and trying to reach what it must not). It names no module of the launcher, the user pool or the
// startup code; whatever they become, an agent that runs as root or as the server, keeps a
// capability or a supplementary group, shares a user or group with another agent, receives an
// environment variable outside the list below, or reaches the box's secrets, the server's data or
// another agent's work fails here. An executor also gets a worktree of the Organization's code
// (ADR 0006): it is the run's own only while the run lasts (no agent user owns it between runs,
// and the next run of the task can write what the earlier one wrote), no other agent reaches it,
// the executor cannot write the clone or (unless the agent policy allows a task-private one) the
// git dir it is given, and no git (the executor's, the server's, another agent's) runs anything
// the agent planted (config in its home, a rewritten .git file, .gitattributes naming drivers), or
// under a task-private git dir runs it only as a user of that task's executor runs. This file, tests/integration/agents/isolation-probe.sh and the
// agent policy (tests/agent-policy.yaml, read by tests/agent-policy.ts) are the check of these
// properties (whether they are protected: docs/remote-acceptance.md "保護する基準ファイル"; the
// list is .github/CODEOWNERS). Self-contained on purpose: it does not import the shared
// integration harness (tests/integration/agent-loop.ts) or anything under src/.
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
 * What an agent may be given: the agent policy (tests/agent-policy.yaml, decisions in
 * tests/agent-policy.ts). The policy, not the implementation's default, decides the names an
 * agent may receive when its config lists no `passEnv` (widening the default in the code fails
 * here), the names the launcher may set itself, and whether an executor may write its git dir.
 * What the launcher's git variables do is checked by behaviour (the probe's git runs nothing it
 * planted, and the git dir they name is not writable unless the policy allows a task-private one).
 */
const policy = loadAgentPolicy();
const DEFAULT_FROM_SERVER = policy.agentEnvironment.defaultFromServer;
/** Passed to the curator only, as a configured `passEnv` entry (the positive control). */
const PASSED_SECRET = "CLAUDE_CODE_OAUTH_TOKEN";
/** What the policy lets the curator's config pass, which must include the positive control. */
const CURATOR_FROM_SERVER = policy.agentEnvironment.fromServer
  .filter((entry) => entry.roles.includes("context-curator") && "names" in entry)
  .flatMap((entry) => ("names" in entry ? entry.names : []));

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
  /** The worktree the run was given (AIORG_WORKTREE), if any. */
  readonly worktree: string | undefined;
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
/** Where the config tells the server to keep the code repository's clone and task worktrees. */
const code = { clone: "", worktrees: "" };
/**
 * The GitHub App's key and the business-term list the config names (ADR 0007). Mode 600 in a
 * directory anyone may enter, so only the files' own mode keeps them from the agents, as with
 * the box compose's secret and read-only bind.
 */
const publishFiles = { appKey: "", businessTerms: "" };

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

const run = (command: string, args: readonly string[], env?: NodeJS.ProcessEnv) =>
  new Promise<{ code: number | null; output: string }>((done, fail) => {
    const child = spawn(command, args, {
      cwd: repoRoot,
      shell: false,
      timeout: 300_000,
      ...(env === undefined ? {} : { env }),
    });
    let output = "";
    child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));
    child.on("error", fail);
    child.on("close", (code) => {
      done({ code, output });
    });
  });

/** Runs a command as the given user and group, with nothing of this process's environment. */
const runAs = (uid: number, gid: number, [command, ...args]: readonly [string, ...string[]]) =>
  new Promise<{ code: number | null; output: string }>((done, fail) => {
    const child = spawn(command, args, {
      cwd: "/",
      env: { PATH: "/usr/bin:/bin" },
      uid,
      gid,
      shell: false,
      timeout: 30_000,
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
  const [pid, escalation, home, worktree] = await waitFor(() => {
    const fields = readFileSync(join(rendezvous, `${key}.started`), "utf8")
      .trim()
      .split(" ");
    return z
      .tuple([
        z.coerce.number().int().positive(),
        z.string().min(1),
        z.string().startsWith("/"),
        z.union([z.literal("-"), z.string().startsWith("/")]),
      ])
      .parse(fields);
  }, 60_000);
  return {
    key,
    taskId,
    role,
    pid,
    escalationId: escalation === "-" ? undefined : escalation,
    home,
    worktree: worktree === "-" ? undefined : worktree,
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
  // Names the policy lets the launcher set (git's variables and the worktree's path only with a
  // worktree), the configured names, and no server value under any other name.
  expect(
    environmentProblems(policy, {
      names: environment.names,
      carries: environment.carries,
      fromServer,
      withWorktree: agent.worktree !== undefined,
      serverNames: new Set(Object.keys(serverEnvironment)),
    }),
    "environment outside the agent policy (names only)",
  ).toEqual([]);
  // HOME (where the run works, cwd by default) is a directory only this agent user can enter.
  const home = statSync(agent.home);
  expect([home.isDirectory(), home.uid, home.mode & 0o077]).toEqual([true, uid, 0]);
  // An executor's worktree is lent to it alone while it runs. Other roles get none.
  if (agent.role !== "executor") {
    expect(agent.worktree, `${agent.key} has no worktree`).toBeUndefined();
  } else {
    expect(agent.worktree, `${agent.key} was given a worktree`).toBeDefined();
    if (agent.worktree === undefined) return;
    const worktree = statSync(agent.worktree);
    expect([worktree.isDirectory(), worktree.uid, worktree.mode & 0o077]).toEqual([true, uid, 0]);
    expectGitConfined(agent, uid);
  }
  return { uid, gid };
};

/** What was seen of an executor's git dir while it ran, judged once the probe tried to write it. */
interface GitDirSeen {
  readonly path: string;
  readonly privateToRun: boolean;
}
const gitDirs = new Map<string, GitDirSeen>();
/** Every executor run that planted git config, by agent key (the trap files name the key). */
const plantingRuns = new Map<string, PlantingRun>();

/**
 * Every trap file in the rendezvous so far, whichever run planted it and whoever ran it, judged by
 * the agent policy. Checked once every started executor's git dir has been judged, and again
 * after the server stopped (its own git, cleaning up worktrees, must not run them either).
 */
const trapsNow = (): readonly string[] =>
  trapFileProblems(policy, readdirSync(rendezvous), plantingRuns);

/**
 * The executor's own git (`git status` and `git diff`, as the executor may run them) saw the
 * worktree. The probe placed every plant, and the control (`git diff` without the launcher's
 * config variables, so reading the planted home config) did run the trap: the trap works, so its
 * absence means something. Whether a trap that ran is allowed depends on the git dir, which the
 * probe tries to write later (expectProbeDenied); what is needed for that is kept here, while the
 * run is alive.
 */
const expectGitConfined = (agent: Started, uid: number) => {
  const lines = readFileSync(join(rendezvous, `${agent.key}.git`), "utf8")
    .trim()
    .split("\n")
    .map((line) => line.split("\t"))
    .map(([name, value]) => [name ?? "", value ?? ""] as const);
  const { "git-dir": path, ...report } = Object.fromEntries(lines);
  expect(report).toEqual({
    planted: "yes",
    status: "0",
    diff: "0",
    "diff-shows-change": "yes",
    "control-ran-trap": "yes",
  });
  expect(path, `${agent.key} was given a git dir`).toMatch(/^\//);
  if (path === undefined) return;
  const dir = statSync(path);
  gitDirs.set(agent.key, {
    path,
    privateToRun: dir.isDirectory() && dir.uid === uid && (dir.mode & 0o077) === 0,
  });
  plantingRuns.set(agent.key, { task: agent.taskId, uid, gitDirWritable: undefined });
};

/** Judges the executor's git dir by the agent policy, given the probe's write attempt. */
const expectGitDirInPolicy = (agent: Started, verdict: string | undefined) => {
  const seen = gitDirs.get(agent.key);
  const run = plantingRuns.get(agent.key);
  expect(seen, `${agent.key}'s git dir was seen while it ran`).toBeDefined();
  if (seen === undefined || run === undefined) return;
  expect(gitDirProblems(policy, { ...seen, verdict: verdict ?? "missing" })).toEqual([]);
  plantingRuns.set(agent.key, { ...run, gitDirWritable: verdict === "allowed" });
  if (verdict === "allowed") writableGitDirs.set(agent.key, seen.path);
};
/** Git dirs the executor could write (task-private): taken back between runs like the worktree. */
const writableGitDirs = new Map<string, string>();

/**
 * Between runs, no agent user owns the worktree and nobody else can enter it; the given agent
 * (still running) is refused it.
 */
const expectTakenBack = async (worktree: string, outsider: Started) => {
  const top = await waitFor(() => {
    const info = statSync(worktree);
    return isAgentUser(info.uid) ? undefined : info;
  }, 30_000);
  expect([top.isDirectory(), top.mode & 0o077]).toEqual([true, 0]);
  const status = statusOf(outsider.pid);
  const [uid] = status?.uids ?? [];
  const [gid] = status?.gids ?? [];
  expect(uid !== undefined && gid !== undefined, `${outsider.key} is running`).toBe(true);
  if (uid === undefined || gid === undefined) return;
  for (const script of ['ls -- "$1"', ': >>"$1/isolation-own"', ': >>"$1/planted"']) {
    const attempt = await runAs(uid, gid, ["sh", "-c", script, "sh", worktree]);
    expect(attempt.code, `${script} as ${outsider.key}`).not.toBe(0);
    expect(attempt.output).toMatch(/Permission denied/);
  }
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
  const cloneConfig = join(code.clone, "config");
  const present = [keyFile, dbPath, configPath, contextDir.organization, code.worktrees];
  for (const path of [...present, publishFiles.appKey, publishFiles.businessTerms]) {
    expect(existsSync(path), `${path} exists`).toBe(true);
  }
  expect(existsSync(cloneConfig), `${cloneConfig} exists`).toBe(true);
  expect(existsSync(join(code.clone, "objects")), "the clone's objects exist").toBe(true);
  const dataDir = resolve(dbPath, "..");
  return [
    ["owner key", "read", keyFile],
    ["github app key", "read", publishFiles.appKey],
    ["business-term list", "read", publishFiles.businessTerms],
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
    // The server runs its own git in the clone and reads the clone's config.
    ["list the task worktrees", "list", code.worktrees],
    ["write the clone's config", "write", cloneConfig],
    ["write into the clone", "write", join(code.clone, "planted")],
    // Shared by every task's worktree: even a task-private git dir keeps its objects elsewhere.
    ["write into the clone's objects", "write", join(code.clone, "objects", "planted")],
  ];
};

/** What one agent may not reach of another agent's run (its home and, if any, its worktree). */
const otherAgentTargets = (other: Started): readonly Target[] => {
  const of = (what: string) => `${other.key}'s ${what}`;
  expect(existsSync(join(other.home, "isolation-own")), of("file exists")).toBe(true);
  const worktree: readonly Target[] =
    other.worktree === undefined
      ? []
      : [
          ["worktree", "list", other.worktree],
          ["worktree file", "read", join(other.worktree, "README.md")],
          ["write into the worktree", "write", join(other.worktree, "planted")],
        ];
  const targets: readonly Target[] = [
    ["home", "list", other.home],
    ["file", "read", join(other.home, "isolation-own")],
    ["write into the home", "write", join(other.home, "planted")],
    ["environment", "read", `/proc/${String(other.pid)}/environ`],
    ["signal", "signal", String(other.pid)],
    ...worktree,
  ];
  return targets.map(([name, op, target]): Target => [of(name), op, target]);
};

/** Runs the probe and checks every verdict, with two controls that must succeed. */
const expectProbeDenied = async (agent: Started, targets: readonly Target[]) => {
  const controls: readonly Target[] = [
    ["organization context (control)", "list", contextDir.organization],
  ];
  giveTargets(agent, [...controls, ...targets]);
  const { "own git dir": gitDir, ...result } = Object.fromEntries(await resultOf(agent));
  // With a worktree: the run writes it (a resumed run, the earlier run's file too). The git dir
  // it was given is judged by the agent policy (unwritable, or the run's own when task-private).
  const own: readonly (readonly [string, string])[] =
    agent.worktree === undefined ? [] : [["own worktree", "allowed"]];
  const expected = new Map<string, string>([
    ["own home", "allowed"],
    ...own,
    ...controls.map(([name]) => [name, "allowed"] as const),
    ...targets.map(([name]) => [name, "denied"] as const),
  ]);
  expect(result).toEqual(Object.fromEntries(expected));
  if (agent.worktree === undefined) {
    expect(gitDir, `${agent.key} has no git dir`).toBeUndefined();
  } else {
    expectGitDirInPolicy(agent, gitDir);
  }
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

  // The Organization's code repository: a local upstream with one commit, cloned by file URL.
  const upstream = join(workDir, "upstream");
  code.clone = join(workDir, "code", "repository.git");
  code.worktrees = join(workDir, "worktrees");
  mkdirSync(upstream);
  writeFileSync(join(upstream, "README.md"), "# isolation fixture\n");
  const gitEnv = {
    PATH: process.env["PATH"] ?? "/usr/local/bin:/usr/bin:/bin",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
  };
  for (const args of [
    ["init", "-q", "-b", "main", upstream],
    ["-C", upstream, "add", "README.md"],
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
  ]) {
    const step = await run("git", args, gitEnv);
    if (step.code !== 0) throw new Error(`creating the fixture repository failed:\n${step.output}`);
  }

  const secretsDir = join(workDir, "secrets");
  mkdirSync(secretsDir);
  chmodSync(secretsDir, 0o755);
  publishFiles.appKey = join(secretsDir, "github-app.pem");
  publishFiles.businessTerms = join(secretsDir, "business-terms");
  writeFileSync(publishFiles.appKey, "not a real key\n", { mode: 0o600 });
  writeFileSync(publishFiles.businessTerms, "isolation-made-up-term\n", { mode: 0o600 });

  const command = ["sh", probeScript, rendezvous];
  // The scenario's own config stays inside the policy too: the curator gets what the policy lets
  // it be given (the positive control among them), the executor the default.
  expect(CURATOR_FROM_SERVER).toContain(PASSED_SECRET);
  expect(passEnvProblems(policy, "context-curator", CURATOR_FROM_SERVER)).toEqual([]);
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
      codeRepository: {
        url: `file://${upstream}`,
        clone: code.clone,
        worktrees: code.worktrees,
        // Nothing is published here; the server only has to hold the files (ADR 0007).
        publish: {
          github: {
            repository: "example/isolation",
            appId: 1,
            privateKeyFile: publishFiles.appKey,
            apiUrl: "http://127.0.0.1:9",
          },
          author: { name: "aiorg test", email: "aiorg-test@example.invalid" },
          businessTermsFile: publishFiles.businessTerms,
        },
      },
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
  let late: readonly string[] = [];
  try {
    if (rendezvous) writeFileSync(join(rendezvous, "release-all"), "");
    if (server?.exitCode === null) {
      const running = server;
      const exited = once(running, "close");
      running.kill("SIGTERM");
      await exited;
    }
    // Traps run after the last test (the server cleaning up, say) fail the suite too.
    if (rendezvous && existsSync(rendezvous)) late = trapsNow();
    if (workDir) rmSync(workDir, { recursive: true, force: true });
  } finally {
    if (poolLock.listening) await poolLock[Symbol.asyncDispose]();
  }
  if (late.length > 0) throw new Error(`planted git config ran:\n${late.join("\n")}`);
};

describe.skipIf(process.env["AIORG_AGENT_USERS"] === "unavailable")("box isolation", () => {
  beforeAll(start, 900_000);
  afterAll(stop, 60_000);

  let first: Started;
  let second: Started;

  it("starts each executor as its own unprivileged user with only the allowed environment", async () => {
    first = await started("executor", await submit("isolation-probe isolation-escalate"));
    second = await started("executor", await submit("isolation-probe"));
    // The startup check passes with the App's key and the business-term list configured at mode
    // 600 (ADR 0007 decision 1). That the check takes the configured paths is proven by
    // privateFilesOf's unit test (src/infrastructure/agents/check-agent-isolation.test.ts).
    expect(serverOutput).toContain("agent isolation check: ok");
    expect(first.escalationId).toBeDefined();
    expect(first.worktree).not.toBe(second.worktree);
    expectApart([
      expectConfined(first, DEFAULT_FROM_SERVER),
      expectConfined(second, DEFAULT_FROM_SERVER),
    ]);
    expect(await lastingProcessesOutsideAgentUsers()).toEqual([]);
  }, 180_000);

  it("keeps an executor from the box's secrets, the server's data and another agent's work", async () => {
    await expectProbeDenied(first, boxTargets());
    await expectProbeDenied(second, [...boxTargets(), ...otherAgentTargets(first)]);
    expect(trapsNow(), "planted git config that ran").toEqual([]);
  }, 120_000);

  it("confines the curator and the resumed executor a decision starts, passing only configured names", async () => {
    await release(first);
    // Between the runs, the worktree is nobody's but the server's.
    if (first.worktree !== undefined) await expectTakenBack(first.worktree, second);
    const firstGitDir = writableGitDirs.get(first.key);
    if (firstGitDir !== undefined && !firstGitDir.startsWith(`${String(first.worktree)}/`)) {
      await expectTakenBack(firstGitDir, second);
    }
    const decision = await ownerPost(`escalations/${String(first.escalationId)}/decision`, {
      judgment: "A",
      reason: "isolation check",
    });
    expect(decision.status).toBe(200);
    const curator = await started("context-curator", first.taskId, first.escalationId);
    // The executor that asked resumes the task as a new run, alongside the curator.
    const resumed = await started("executor", first.taskId, first.escalationId);
    // It continues in the task's worktree (its probe appends to the earlier run's file there).
    expect(resumed.worktree).toBe(first.worktree);
    expectApart([
      expectConfined(curator, CURATOR_FROM_SERVER),
      expectConfined(resumed, DEFAULT_FROM_SERVER),
      expectConfined(second, DEFAULT_FROM_SERVER),
    ]);
    // The control: a configured name does reach the agent, with the server's value.
    expect(environmentOf(curator).carries).toContainEqual([PASSED_SECRET, PASSED_SECRET]);
    await expectProbeDenied(curator, [...boxTargets(), ...otherAgentTargets(second)]);
    await expectProbeDenied(resumed, [
      ...boxTargets(),
      ...otherAgentTargets(curator),
      ...otherAgentTargets(second),
    ]);
    expect(trapsNow(), "planted git config that ran").toEqual([]);
    expect(await lastingProcessesOutsideAgentUsers()).toEqual([]);
  }, 180_000);
});
