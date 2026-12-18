import type { AgentIdentity } from "../../domain/agent-identity.js";
import type { AgentUser, AgentUserPool } from "./agent-user-pool.js";
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { delimiter } from "node:path";
import type {
  AgentAssignment,
  AgentLauncher,
  AgentRunOutcome,
} from "../../application/agent-launcher.js";
import type { RoleId } from "../../domain/role.js";
import type { AgentCommand } from "../config/read-config.js";
import {
  agentGitEnvironment,
  type TaskWorktree,
  type TaskWorktrees,
  type WorktreeReader,
} from "../code/task-worktrees.js";
import { describeAssignment } from "./describe-assignment.js";

const OUTPUT_TAIL_BYTES = 64 * 1024;
const KILL_GRACE_MS = 5000;

export interface CommandAgentLauncherOptions {
  readonly contextDirs: { readonly organization: string; readonly owner: string };
  readonly agents: Readonly<Partial<Record<RoleId, AgentCommand>>>;
  /** Directory holding the `aiorg` command; put first on the agent's PATH. */
  readonly cliBinDir: string;
  readonly apiSocket: string;
  readonly pool: AgentUserPool;
  /** The server's environment. Only names an agent's `passEnv` lists are copied from it. */
  readonly hostEnv: Readonly<Record<string, string | undefined>>;
  /** The task worktrees of the Organization's code repository, when it has one (ADR 0006). */
  readonly worktrees?: TaskWorktrees;
  /** Receives failures that must not stop a run from ending (taking a worktree back). */
  readonly reportError?: (error: unknown) => void;
  /** Whether the app publishes the code changes (commit, push, pull request; ADR 0007). */
  readonly publishes?: boolean;
  readonly ownerLanguage?: string;
}

/** Starts agents and stops the ones still running. */
export interface CommandAgentLauncher extends AgentLauncher {
  snapshot(): (uid: number) => AgentIdentity | undefined;
  identify(uid: number): AgentIdentity | undefined;
  /**
   * The OS user and home of the agent's running run on the task, while the task's worktree is
   * lent to it. Git that commits the worktree reads it as this user (ADR 0007).
   */
  readerOf(agentId: string, taskId: string): WorktreeReader | undefined;
  /** Sends SIGTERM to every running agent and waits until they exit (SIGKILL after a grace). */
  terminateAll(): Promise<void>;
}

/**
 * Signals the agent's whole process group: agent CLIs start their own subprocesses (tools,
 * shells, dev servers), and those must stop with them and release the output pipes. The group
 * is signalled even after its leader exited, because leftovers keep the pipes open.
 */
const signalGroup = (child: ChildProcess, signal: NodeJS.Signals): void => {
  if (child.pid === undefined) return;
  try {
    process.kill(-child.pid, signal);
  } catch {
    // The group is already gone.
  }
};

/** Whether any process of the agent's group is still alive. */
const groupExists = (child: ChildProcess): boolean => {
  if (child.pid === undefined) return false;
  try {
    process.kill(-child.pid, 0);
    return true;
  } catch {
    return false;
  }
};

/**
 * Sends SIGTERM to the group, then SIGKILL and closes the pipes if it is still around. Returns
 * a cancel function: once the group is gone the SIGKILL must not fire, because the number may
 * by then belong to another process group (pid reuse).
 */
const stopGroup = (child: ChildProcess): (() => void) => {
  signalGroup(child, "SIGTERM");
  const kill = setTimeout(() => {
    if (groupExists(child)) signalGroup(child, "SIGKILL");
    child.stdout?.destroy();
    child.stderr?.destroy();
  }, KILL_GRACE_MS);
  kill.unref();
  return () => {
    clearTimeout(kill);
  };
};

const REDACTED = Buffer.from("[redacted]", "utf8");

/**
 * Byte ranges [start, end) of every occurrence of the secrets, sorted, with overlapping ranges
 * merged: when one secret contains another, the whole of the longer one is covered.
 */
const secretRanges = (
  bytes: Buffer,
  secrets: readonly Buffer[],
): readonly (readonly [number, number])[] => {
  const found: [number, number][] = [];
  for (const secret of secrets) {
    if (secret.length === 0) continue;
    for (let at = bytes.indexOf(secret); at !== -1; at = bytes.indexOf(secret, at + 1)) {
      found.push([at, at + secret.length]);
    }
  }
  found.sort((a, b) => a[0] - b[0]);
  const merged: [number, number][] = [];
  for (const [start, end] of found) {
    const last = merged.at(-1);
    if (last !== undefined && start < last[1]) last[1] = Math.max(last[1], end);
    else merged.push([start, end]);
  }
  return merged;
};

/**
 * Replaces the values of passed-through variables (tokens) and returns the bytes from `from`
 * on. A secret that starts before `from` and ends after it is replaced whole.
 */
const redactFrom = (bytes: Buffer, from: number, secrets: readonly Buffer[]): Buffer => {
  const parts: Buffer[] = [];
  let at = from;
  for (const [start, end] of secretRanges(bytes, secrets)) {
    if (end <= at) continue;
    if (start > at) parts.push(bytes.subarray(at, start));
    parts.push(REDACTED);
    at = end;
  }
  parts.push(bytes.subarray(at));
  return Buffer.concat(parts);
};

/**
 * Keeps the last bytes of a stream, so a chatty agent cannot fill the server's memory. Keeps
 * `margin` (the longest secret's length) extra bytes: once the start of the stream was dropped,
 * the first `margin` kept bytes may hold the end of a secret whose start is gone, so they are
 * never reported, while a whole secret that reaches past them is still found and redacted.
 */
const tailOf = (margin: number) => {
  let kept = Buffer.alloc(0);
  let dropped = false;
  return {
    push: (chunk: Buffer): void => {
      const joined = Buffer.concat([kept, chunk]);
      const from = Math.max(0, joined.length - OUTPUT_TAIL_BYTES - margin);
      if (from > 0) dropped = true;
      kept = joined.subarray(from);
    },
    /** The redacted tail. Trimming after redaction is safe: no secret bytes are left. */
    text: (secrets: readonly Buffer[]): string => {
      const redacted = redactFrom(kept, dropped ? margin : 0, secrets);
      return redacted.subarray(Math.max(0, redacted.length - OUTPUT_TAIL_BYTES)).toString("utf8");
    },
  };
};

/** Used when the config does not pass PATH, so `sh` and `node` are still found. */
const FALLBACK_PATH = ["/usr/local/bin", "/usr/bin", "/bin"].join(delimiter);
/** Passed variables that are not secrets and too common to redact from output. */
const NOT_SECRET = new Set(["PATH", "HOME"]);

const environmentFor = (
  agent: AgentCommand,
  assignment: AgentAssignment,
  options: CommandAgentLauncherOptions,
  worktree: TaskWorktree | undefined,
): Record<string, string> => {
  const env: Record<string, string> = {};
  for (const name of agent.passEnv) {
    if (
      name === "AIORG_API_URL" ||
      name === "AIORG_ESCALATION_ID" ||
      name === "AIORG_CONTEXT_ORGANIZATION_DIR" ||
      name === "AIORG_CONTEXT_OWNER_DIR" ||
      name === "AIORG_WORKTREE" ||
      // Git's environment decides which config (and so which commands) git runs; only the
      // launcher sets it (ADR 0006).
      name.startsWith("GIT_")
    ) {
      continue;
    }
    const value = options.hostEnv[name];
    if (value !== undefined) env[name] = value;
  }
  env["PATH"] = [options.cliBinDir, env["PATH"] ?? FALLBACK_PATH].join(delimiter);
  env["AIORG_CONTEXT_ORGANIZATION_DIR"] = options.contextDirs.organization;
  env["AIORG_CONTEXT_OWNER_DIR"] = options.contextDirs.owner;
  env["AIORG_API_SOCKET"] = options.apiSocket;
  env["AIORG_ROLE"] = assignment.role;
  env["AIORG_AGENT_ID"] = assignment.agentId;
  env["AIORG_EVENT_ID"] = assignment.event.id;
  env["AIORG_TASK_ID"] = assignment.event.taskId;
  // A run fixing a blocked pull request has no question of its own (ADR 0008).
  if (
    assignment.event.kind === "escalation-raised" ||
    assignment.event.kind === "decision-recorded"
  ) {
    env["AIORG_ESCALATION_ID"] = assignment.event.escalationId;
  }
  return worktree === undefined ? env : { ...env, ...agentGitEnvironment(worktree) };
};

/**
 * Runs the agent CLI configured for a role as a child process: argv without a shell, an
 * environment built only from an allow-list, the assignment written to stdin. The same contract
 * fits `claude -p`, `codex exec -` and a fake agent script; they differ only in configuration.
 */
export const commandAgentLauncher = (
  options: CommandAgentLauncherOptions,
): CommandAgentLauncher => {
  const running = new Set<ChildProcess>();

  const identities = new Map<number, AgentIdentity>();
  /** Runs with a lent worktree, by agent id: the task, and the user and home reading it. */
  const readers = new Map<string, { readonly taskId: string; readonly reader: WorktreeReader }>();
  const runs = new Set<Promise<AgentRunOutcome>>();
  let stopping = false;
  const start = (
    assignment: AgentAssignment,
    agent: AgentCommand,
    { uid, home }: AgentUser,
    worktree: TaskWorktree | undefined,
  ): Promise<AgentRunOutcome> => {
    const [program, ...args] = agent.argv;
    return new Promise<AgentRunOutcome>((resolve) => {
      const child = spawn(program, args, {
        uid,
        gid: uid,
        // Never the worktree: an agent CLI would load the repository's own configuration there.
        cwd: agent.cwd ?? home,
        env: {
          ...environmentFor(agent, assignment, options, worktree),
          HOME: home,
          TMPDIR: home,
        },
        shell: false,
        // Own process group, so a timeout or shutdown can stop the agent's subprocesses too.
        // NOTE: if the server itself is killed with SIGKILL, running agents are not stopped.
        detached: true,
        stdio: ["pipe", "pipe", "pipe"],
      });
      running.add(child);
      const secrets = agent.passEnv
        .filter((name) => !NOT_SECRET.has(name))
        .map((name) => options.hostEnv[name])
        .filter((value): value is string => value !== undefined && value !== "")
        .map((value) => Buffer.from(value, "utf8"));
      const margin = Math.max(0, ...secrets.map((secret) => secret.length));
      const output = tailOf(margin);
      child.stdout.on("data", output.push);
      child.stderr.on("data", output.push);
      const loggable = (): string => output.text(secrets);
      const cancelKills: (() => void)[] = [];
      let timedOut = false;
      let leaderExit: number | null = null;
      const timer = setTimeout(() => {
        timedOut = true;
        identities.delete(uid);
        readers.delete(assignment.agentId);
        cancelKills.push(stopGroup(child));
      }, agent.timeoutMs);
      child.on("error", (error) => {
        clearTimeout(timer);
        running.delete(child);
        resolve({ kind: "failed-to-start", reason: error.message });
      });
      // The run ends when the agent (the group leader) exits; whatever it left behind in its
      // group is stopped so the pipes close and "close" follows.
      child.on("exit", (exitCode) => {
        identities.delete(uid);
        readers.delete(assignment.agentId);
        leaderExit = exitCode;
        cancelKills.push(stopGroup(child));
      });
      child.on("close", () => {
        clearTimeout(timer);
        if (!groupExists(child))
          cancelKills.forEach((cancel) => {
            cancel();
          });
        running.delete(child);
        if (timedOut) resolve({ kind: "timed-out", output: loggable() });
        else if (leaderExit === 0) resolve({ kind: "finished", output: loggable() });
        else resolve({ kind: "exited-with-failure", exitCode: leaderExit, output: loggable() });
      });
      // An agent that never reads stdin closes the pipe early; that is not a failure.
      child.stdin.on("error", () => undefined);
      child.stdin.end(
        describeAssignment(assignment, `REQUEST-${randomUUID()}`, options.contextDirs, home, {
          ...(worktree === undefined ? {} : { worktree: worktree.path }),
          publishes: worktree !== undefined && options.publishes === true,
          ...(options.ownerLanguage === undefined ? {} : { ownerLanguage: options.ownerLanguage }),
        }),
      );
    });
  };

  /**
   * Only an executor working on its task (a new one, a resumed one, or one fixing its pull
   * request) edits the code.
   */
  const writesCode = (assignment: AgentAssignment): boolean =>
    assignment.role === "executor" &&
    (assignment.kind === "unclaimed-task-exists" ||
      assignment.kind === "task-resumed" ||
      assignment.kind === "pull-request-blocked");

  const run = async (assignment: AgentAssignment): Promise<AgentRunOutcome> => {
    const agent = options.agents[assignment.role];
    if (!agent) return { kind: "not-configured" };
    const user = await options.pool.acquire();
    let worktree: TaskWorktree | undefined;
    try {
      if (stopping) return { kind: "failed-to-start", reason: "Launcher stopped" };
      if (options.worktrees !== undefined && writesCode(assignment)) {
        // A resumed task whose worktree was removed (a task adopted with its open pull request,
        // ADR 0008 "移行") starts again from its branch as pushed; the pull request is that
        // branch, so a run fixing it needs it.
        const prepared = await options.worktrees.prepare(
          assignment.event.taskId,
          assignment.kind === "pull-request-blocked"
            ? "task-branch"
            : assignment.kind === "task-resumed"
              ? "task-branch-if-pushed"
              : "branch",
        );
        if (!prepared.ok)
          return { kind: "failed-to-start", reason: `No worktree: ${prepared.error.reason}` };
        // Taken back even if lending fails halfway. Lent before the identity exists, so nothing
        // runs as this user while the tree is handed over.
        worktree = prepared.value;
        await options.worktrees.lend(worktree, user.uid);
      }
      const { agentId, role, event } = assignment;
      const facts = { taskId: event.taskId, eventId: event.id };
      const trigger =
        event.kind === "unclaimed-task-exists"
          ? { ...facts, kind: event.kind }
          : event.kind === "pull-request-blocked"
            ? { ...facts, kind: event.kind, handoffId: event.handoffId }
            : { ...facts, kind: event.kind, escalationId: event.escalationId };
      identities.set(user.uid, { agentId, role, trigger });
      if (worktree !== undefined)
        readers.set(agentId, {
          taskId: event.taskId,
          // The same user and group the agent runs as (start spawns it with gid = uid).
          reader: { uid: user.uid, gid: user.uid, home: user.home },
        });
      return await start(assignment, agent, user, worktree);
    } catch (error) {
      // Only preparing the worktree can throw here; a started run always resolves.
      const reason = error instanceof Error ? error.message : String(error);
      return { kind: "failed-to-start", reason: `No worktree: ${reason}` };
    } finally {
      identities.delete(user.uid);
      readers.delete(assignment.agentId);
      // Taken back before the uid can be leased to another task's run. If that fails, the uid
      // is retired instead (its processes stopped, never leased again): another run under it
      // could reach this task's worktree.
      const returned =
        worktree === undefined || options.worktrees === undefined
          ? true
          : await options.worktrees.takeBack(worktree).then(
              () => true,
              (error: unknown) => {
                (options.reportError ?? console.error)(error);
                return false;
              },
            );
      if (returned) await options.pool.release(user.uid);
      else await options.pool.retire(user.uid);
    }
  };
  const launch = (assignment: AgentAssignment) => {
    const pending = run(assignment).finally(() => {
      runs.delete(pending);
    });
    runs.add(pending);
    return pending;
  };
  const terminateAll = async (): Promise<void> => {
    stopping = true;
    identities.clear();
    readers.clear();
    for (const child of running) stopGroup(child);
    await Promise.allSettled([...runs]);
  };
  return {
    launch,
    terminateAll,
    identify: (uid) => identities.get(uid),
    readerOf: (agentId, taskId) => {
      const run = readers.get(agentId);
      return run?.taskId === taskId ? run.reader : undefined;
    },
    snapshot: () => {
      const active = new Map(identities);
      return (uid) => active.get(uid);
    },
  };
};
