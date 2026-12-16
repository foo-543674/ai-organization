import { spawn } from "node:child_process";
import { chmod, lchown, lstat, mkdir, readdir, rename, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { err, ok, type Result } from "../../domain/result.js";
import type { CodeRepository } from "../config/read-config.js";

/** A task's worktree: the files the executor edits and the git dir its git commands use. */
export interface TaskWorktree {
  readonly path: string;
  /** The worktree's admin dir inside the clone. Owned by the server; agents only read it. */
  readonly gitDir: string;
}

export interface WorktreeUnavailable {
  readonly kind: "worktree-unavailable";
  readonly reason: string;
}

/** Prepares, lends and takes back the per-task worktrees of the Organization's code repository. */
export interface TaskWorktrees {
  /** Creates the task's worktree from the latest branch, or reuses it when the task resumes. */
  prepare(taskId: string): Promise<Result<TaskWorktree, WorktreeUnavailable>>;
  /** Hands the worktree to the run's user. Call it before the agent starts. */
  lend(worktree: TaskWorktree, uid: number): Promise<void>;
  /** Cuts every agent off the worktree. Call it before the run's user goes back to the pool. */
  takeBack(worktree: TaskWorktree): Promise<void>;
  /** Removes every worktree except those of the given tasks (startup cleanup). */
  removeExcept(keepTaskIds: ReadonlySet<string>): Promise<void>;
}

interface Options {
  /** Changes an entry's owner without following symlinks. Tests replace it (they run as non-root). */
  readonly setOwner?: (path: string, uid: number, gid: number) => Promise<void>;
  readonly gitTimeoutMs?: { readonly network: number; readonly local: number };
  /**
   * Whether a process of a past run of the user may still be running (the agent user pool's
   * `leftBehind`: only a user taken out of the pool without its processes stopped).
   */
  readonly leftBehind: (uid: number) => Promise<boolean>;
}

const TASK_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const OUTPUT_TAIL = 2000;

/**
 * Config for every git run in the box (the server's and the agents'): no hooks, no fsmonitor
 * command, no credential helper, and only https and local file transports. Commands configured
 * elsewhere (filter and diff drivers) can come only from the clone's config, which the server
 * writes and agents cannot change.
 */
const SERVER_GIT_CONFIG = [
  "core.hooksPath=/dev/null",
  "core.fsmonitor=false",
  "credential.helper=",
  "protocol.allow=never",
  "protocol.https.allow=always",
  "protocol.file.allow=always",
] as const;

const AGENT_GIT_CONFIG = [
  ["core.hooksPath", "/dev/null"],
  ["core.fsmonitor", "false"],
  // The worktree belongs to the run's user and the clone to the server; GIT_DIR is fixed below,
  // so no repository is discovered from an agent-controlled directory.
  ["safe.directory", "*"],
  // Lending changes owners and ctimes; compare contents instead of failing stat checks.
  ["core.trustctime", "false"],
  ["core.checkStat", "minimal"],
] as const;

/**
 * Environment for the executor's `git status` / `git diff`. GIT_DIR points at the worktree's
 * admin dir in the clone (owned by the server), so a `.git` file the agent rewrites in the
 * worktree is ignored, and no system or global config (which the agent could write) is read.
 */
export const agentGitEnvironment = (worktree: TaskWorktree): Record<string, string> => {
  const env: Record<string, string> = {
    AIORG_WORKTREE: worktree.path,
    GIT_DIR: worktree.gitDir,
    GIT_WORK_TREE: worktree.path,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_COUNT: String(AGENT_GIT_CONFIG.length),
  };
  AGENT_GIT_CONFIG.forEach(([key, value], index) => {
    env[`GIT_CONFIG_KEY_${String(index)}`] = key;
    env[`GIT_CONFIG_VALUE_${String(index)}`] = value;
  });
  return env;
};

const isMissing = (error: unknown): boolean =>
  error instanceof Error && "code" in error && error.code === "ENOENT";

const describeError = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/**
 * Runs git for the server: argv without a shell, and an environment that holds none of the
 * server's variables (they include the box's secrets).
 */
const runGit = (
  args: readonly string[],
  home: string,
  timeoutMs: number,
): Promise<Result<void, string>> =>
  new Promise((resolve) => {
    const child = spawn("git", [...SERVER_GIT_CONFIG.flatMap((pair) => ["-c", pair]), ...args], {
      cwd: home,
      env: {
        PATH: "/usr/local/bin:/usr/bin:/bin",
        HOME: home,
        LC_ALL: "C",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_TERMINAL_PROMPT: "0",
      },
      shell: false,
      stdio: ["ignore", "ignore", "pipe"],
      timeout: timeoutMs,
      killSignal: "SIGKILL",
    });
    let output = "";
    child.stderr.on("data", (chunk: Buffer) => {
      output = (output + chunk.toString("utf8")).slice(-OUTPUT_TAIL);
    });
    const command = `git ${(args[0] === "--git-dir" ? args[2] : args[0]) ?? ""}`;
    child.on("error", (error) => {
      resolve(err(`${command} could not start: ${error.message}`));
    });
    child.on("close", (code, signal) => {
      if (code === 0) resolve(ok(undefined));
      else {
        const how = signal ?? `exit ${String(code)}`;
        resolve(err(`${command} failed (${how}): ${output.trim()}`));
      }
    });
  });

/**
 * Keeps one clone of the Organization's code repository and a worktree per task (ADR 0006).
 * Between runs a worktree's top directory belongs to the server with mode 0700, so no agent
 * reaches it; for a run it is lent to that run's user.
 */
export const taskWorktrees = (repository: CodeRepository, options: Options): TaskWorktrees => {
  const setOwner = options.setOwner ?? lchown;
  const timeouts = options.gitTimeoutMs ?? { network: 5 * 60_000, local: 60_000 };
  const serverUid = process.geteuid?.() ?? 0;
  const serverGid = process.getegid?.() ?? 0;
  const { cloneDir, worktreesDir } = repository;
  // The clone's parent is the server's own directory; git runs there and finds no repository.
  const home = dirname(cloneDir);
  let queue: Promise<unknown> = Promise.resolve();
  /** Runs git operations on the clone one at a time (git locks refs and the worktree list). */
  const inTurn = <T>(operation: () => Promise<T>): Promise<T> => {
    const next = queue.then(operation, operation);
    queue = next.catch(() => undefined);
    return next;
  };

  /**
   * The server runs git in the clone's parent and reads the clone's config, which can name
   * commands. Both must be the server's own and unwritable by anybody else (an agent could
   * otherwise plant a clone or its config in a shared place such as /tmp).
   */
  const ensureServerOwned = async (path: string, what: string): Promise<void> => {
    const info = await lstat(path);
    if (!info.isDirectory() || info.uid !== serverUid || (info.mode & 0o022) !== 0)
      throw new Error(`Unsafe ${what}: it must be the server's directory, writable only by it`);
  };

  const prepareDirectories = async (): Promise<void> => {
    await mkdir(home, { recursive: true, mode: 0o755 });
    await ensureServerOwned(home, "directory of the clone");
    const clone = await lstat(cloneDir).catch((error: unknown) => {
      if (isMissing(error)) return undefined;
      throw error;
    });
    if (clone !== undefined) await ensureServerOwned(cloneDir, "clone");
    await mkdir(worktreesDir, { recursive: true, mode: 0o711 });
    const info = await lstat(worktreesDir);
    if (!info.isDirectory() || info.uid !== serverUid)
      throw new Error("Unsafe worktrees directory");
    await chmod(worktreesDir, 0o711);
  };

  const ensureClone = async (): Promise<Result<void, string>> => {
    try {
      await lstat(join(cloneDir, "HEAD"));
      return ok(undefined);
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
    const staging = join(home, `.${basename(cloneDir)}.cloning`);
    await rm(staging, { recursive: true, force: true });
    const cloned = await runGit(
      [
        "clone",
        "--bare",
        "--single-branch",
        "--branch",
        repository.branch,
        "--",
        repository.url,
        staging,
      ],
      home,
      timeouts.network,
    );
    if (!cloned.ok) {
      await rm(staging, { recursive: true, force: true });
      return cloned;
    }
    await rename(staging, cloneDir);
    return ok(undefined);
  };

  const createWorktree = async (path: string): Promise<Result<void, string>> => {
    const cloned = await ensureClone();
    if (!cloned.ok) return cloned;
    const branchRef = `refs/heads/${repository.branch}`;
    const fetched = await runGit(
      ["--git-dir", cloneDir, "fetch", "--no-tags", "origin", `+${branchRef}:${branchRef}`],
      home,
      timeouts.network,
    );
    if (!fetched.ok) return fetched;
    // A directory left by an interrupted attempt is not a worktree git knows; start over.
    await rm(path, { recursive: true, force: true });
    await runGit(["--git-dir", cloneDir, "worktree", "prune"], home, timeouts.local);
    return runGit(
      ["--git-dir", cloneDir, "worktree", "add", "--detach", "--", path, branchRef],
      home,
      timeouts.local,
    );
  };

  const prepare = (taskId: string): Promise<Result<TaskWorktree, WorktreeUnavailable>> =>
    inTurn(async () => {
      const unavailable = (reason: string) =>
        err({ kind: "worktree-unavailable", reason } as const);
      if (!TASK_ID.test(taskId) || taskId.includes(".."))
        return unavailable("task id cannot name a worktree");
      try {
        await prepareDirectories();
        const path = join(worktreesDir, taskId);
        const gitDir = join(cloneDir, "worktrees", taskId);
        const existing = await lstat(path).catch((error: unknown) => {
          if (isMissing(error)) return undefined;
          throw error;
        });
        const adminExists = await lstat(join(gitDir, "gitdir")).then(
          () => true,
          (error: unknown) => {
            if (isMissing(error)) return false;
            throw error;
          },
        );
        if (existing === undefined || !adminExists) {
          const created = await createWorktree(path);
          if (!created.ok) return unavailable(created.error);
          const admin = await lstat(join(gitDir, "gitdir"));
          if (!admin.isFile()) return unavailable("worktree admin directory is missing");
        } else if (!existing.isDirectory()) {
          return unavailable("worktree path is not a directory");
        }
        await setOwner(path, serverUid, serverGid);
        await chmod(path, 0o700);
        return ok({ path, gitDir });
      } catch (error) {
        return unavailable(describeError(error));
      }
    });

  /** Gives every entry to the user, never following symlinks. */
  const giveTree = async (dir: string, uid: number): Promise<void> => {
    for (const name of await readdir(dir)) {
      const entry = join(dir, name);
      const info = await lstat(entry);
      if (info.isDirectory()) {
        await setOwner(entry, uid, uid);
        await giveTree(entry, uid);
      } else if (info.nlink === 1) {
        await setOwner(entry, uid, uid);
      }
      // A non-directory with more than one link may share its inode with a file outside the
      // worktree (a context file, for instance). It keeps its owner; the user can still replace it.
    }
  };

  /** Every user each worktree was lent to while the server runs (a box restart stops agents). */
  const borrowers = new Map<string, Set<number>>();

  const lend = async ({ path }: TaskWorktree, uid: number): Promise<void> => {
    if (!Number.isInteger(uid) || uid <= 0) throw new Error("Unsafe worktree borrower");
    const top = await lstat(path);
    if (!top.isDirectory() || top.uid !== serverUid) throw new Error("Unsafe worktree");
    // The walk is safe only if nobody can change the tree meanwhile. The top directory is the
    // server's with mode 0700, so no process gets in by path; a process of an earlier borrower
    // still inside (its working directory or an open file) could swap a directory for a
    // symlink and make the walk give away files outside the worktree. Such a process can only
    // belong to a user the pool took out without stopping it: released users were cleaned,
    // and their later leases cannot get in. Root cannot see another user's working directory
    // or files without CAP_SYS_PTRACE, so the check is by user, not by what is inside.
    const earlier = borrowers.get(path) ?? new Set<number>();
    for (const borrower of earlier) {
      if (await options.leftBehind(borrower))
        throw new Error("An earlier borrower of the worktree may still be running");
    }
    borrowers.set(path, new Set([...earlier, uid]));
    await giveTree(path, uid);
    await setOwner(path, uid, uid);
    await chmod(path, 0o700);
  };

  const takeBack = async ({ path }: TaskWorktree): Promise<void> => {
    // The worktrees directory is the server's, so the agent could not replace the top directory.
    await setOwner(path, serverUid, serverGid);
    await chmod(path, 0o700);
  };

  const removeExcept = (keep: ReadonlySet<string>): Promise<void> =>
    inTurn(async () => {
      let names: string[];
      try {
        names = await readdir(worktreesDir);
      } catch (error) {
        if (isMissing(error)) return;
        throw error;
      }
      for (const name of names) {
        if (!keep.has(name)) await rm(join(worktreesDir, name), { recursive: true, force: true });
      }
      const cloned = await lstat(join(cloneDir, "HEAD")).then(
        () => true,
        () => false,
      );
      if (!cloned) return;
      await ensureServerOwned(home, "directory of the clone");
      await ensureServerOwned(cloneDir, "clone");
      const pruned = await runGit(
        ["--git-dir", cloneDir, "worktree", "prune"],
        home,
        timeouts.local,
      );
      if (!pruned.ok) throw new Error(pruned.error);
    });

  return { prepare, lend, takeBack, removeExcept };
};
