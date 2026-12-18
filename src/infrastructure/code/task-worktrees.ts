import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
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

/**
 * Where a task's worktree starts when it has to be created: the latest branch (a new task), or
 * the task's branch as it was pushed (a task resumed after its worktree was removed, ADR 0008
 * "移行"): `task-branch` requires it, `task-branch-if-pushed` falls back to the latest branch
 * when nothing was pushed for the task yet.
 */
export type WorktreeStart = "branch" | "task-branch-if-pushed" | "task-branch";

/** What merging the latest branch into the task's worktree did (`aiorg update-branch`). */
export type BranchUpdate =
  | { readonly kind: "up-to-date"; readonly base: string }
  | {
      readonly kind: "merged";
      readonly commit: string;
      readonly base: string;
      /** Paths left with conflict markers in the merge commit, for the executor to resolve. */
      readonly conflicts: readonly string[];
    };

export type UpdateRefused =
  | { readonly kind: "uncommitted-changes" }
  | { readonly kind: "git-failed"; readonly reason: string };

/** Prepares, lends and takes back the per-task worktrees of the Organization's code repository. */
export interface TaskWorktrees {
  /**
   * Creates the task's worktree (from where `start` says, the latest branch by default), or
   * reuses it when the task resumes.
   */
  prepare(
    taskId: string,
    start?: WorktreeStart,
  ): Promise<Result<TaskWorktree, WorktreeUnavailable>>;
  /**
   * Merges the latest branch into the task's worktree as a new commit on top of its HEAD, so a
   * pull request that conflicts with its base branch can be fixed (ADR 0008). The worktree must
   * have no uncommitted change. Conflicting files are committed with conflict markers, and the
   * worktree's files are brought to the merge commit as the run's user; the executor resolves
   * the markers and commits again. Already merged: nothing changes.
   */
  updateBranch(
    taskId: string,
    reader: WorktreeReader,
    author: CommitAuthor,
  ): Promise<Result<BranchUpdate, UpdateRefused>>;
  /** Hands the worktree to the run's user. Call it before the agent starts. */
  lend(worktree: TaskWorktree, uid: number): Promise<void>;
  /** Cuts every agent off the worktree. Call it before the run's user goes back to the pool. */
  takeBack(worktree: TaskWorktree): Promise<void>;
  /** Removes every worktree except those of the given tasks (startup cleanup). */
  removeExcept(keepTaskIds: ReadonlySet<string>): Promise<void>;
  /**
   * Commits every change in the task's worktree on top of its HEAD (ADR 0007). Git reads the
   * worktree as the run's user, writing into a scratch git dir in that user's home; the server
   * only takes the new objects as a pack through a pipe and moves the worktree's HEAD.
   */
  commit(
    taskId: string,
    reader: WorktreeReader,
    message: string,
    author: CommitAuthor,
    /**
     * Parent the commit on the last pushed commit (or the start of the task) instead of HEAD,
     * so the commits not yet pushed are replaced by this one. When the worktree then has no
     * change from that commit, the unpushed commits are dropped and that commit is returned as
     * both `commit` and `parent`.
     */
    replaceUnpushed?: boolean,
  ): Promise<Result<{ readonly commit: string; readonly parent: string }, CommitRefused>>;
  /**
   * What pushing the task's branch would publish: the commits after the last pushed one (or
   * after the branch it started from). With `selectFiles`, it also reads the files changed
   * between base and head whose paths it selects, as they are at head (deleted ones are left out).
   */
  changesToPush(
    taskId: string,
    selectFiles?: (path: string) => boolean,
  ): Promise<Result<ChangesToPush, PushRefused>>;
  /**
   * Pushes `head` (from changesToPush) to the task's branch of the repository, fast-forward only.
   * `authorization` is an HTTP Authorization header value for https remotes.
   */
  push(
    taskId: string,
    head: string,
    authorization: string | undefined,
  ): Promise<Result<{ readonly branch: string; readonly commit: string }, PushRefused>>;
  /** The commit last pushed for the task, if any. */
  pushedCommit(taskId: string): Promise<string | undefined>;
}

/** The run the worktree is lent to: git reads the worktree as this user, from this home. */
export interface WorktreeReader extends GitUser {
  readonly home: string;
}

export interface CommitAuthor {
  readonly name: string;
  readonly email: string;
}

export type CommitRefused =
  { readonly kind: "no-changes" } | { readonly kind: "git-failed"; readonly reason: string };

export type PushRefused =
  { readonly kind: "nothing-to-push" } | { readonly kind: "git-failed"; readonly reason: string };

export interface ChangesToPush {
  readonly head: string;
  /** The last public commit: the last pushed one, or where the task started from the branch. */
  readonly base: string;
  /**
   * `git log -p` of base..head: each commit starts with a `commit <sha>` line, its message lines
   * are indented by four spaces, and the patch (as text, no context lines) follows.
   */
  readonly log: string;
  /**
   * The changed files `selectFiles` selected, as they are at head, in git's path order: what the
   * task itself wrote. Files a merge of the branch brought as the branch has them are left out
   * (they are public already), so this is what the workflow approval reads.
   */
  readonly files: readonly ChangedFile[];
  /**
   * Every selected path base..head changes, including the ones a merge of the branch brought:
   * what GitHub sees the push update (it asks for the workflows permission from this).
   */
  readonly updatedPaths: readonly string[];
}

/**
 * Which lines of a file at the head of a push differ from the base, numbered as git numbers them
 * (by LF). A new file (or one that was a symlink or a submodule) is new as a whole. Otherwise the
 * lines are the added ones and, where lines were removed, the line just before the removal (and
 * the line just after it, when nothing was added in their place): the lines around a removal are
 * where its effect shows, e.g. a job that lost its `if`.
 */
export type ChangedLines =
  { readonly kind: "new-file" } | { readonly kind: "lines"; readonly lines: readonly number[] };

/** A file as it is at the head of a push. */
export type ChangedFile =
  | {
      readonly kind: "file";
      readonly path: string;
      readonly content: string;
      readonly changed: ChangedLines;
    }
  /** A symlink or a submodule: what it points to is not part of the file. */
  | { readonly kind: "not-a-file"; readonly path: string };

const HUNK_START = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/;

/**
 * The changed lines (ChangedLines) of the one file in a `git diff` patch, in order. Each block of
 * removed and added lines marks its added lines and, if it removed any, the line before it; a
 * block that only removes marks the lines on both sides of the removal.
 */
export const changedLinesInPatch = (patch: string): readonly number[] => {
  const lines = new Set<number>();
  const mark = (line: number) => {
    if (line >= 1) lines.add(line);
  };
  let inHunk = false;
  /** The number, at head, of the next added or context line. */
  let next = 0;
  let removed = 0;
  let added = 0;
  const closeBlock = () => {
    if (removed > 0) {
      mark(next - added - 1);
      if (added === 0) mark(next);
    }
    removed = 0;
    added = 0;
  };
  for (const text of patch.split("\n")) {
    const hunk = HUNK_START.exec(text);
    if (hunk !== null) {
      closeBlock();
      inHunk = true;
      const start = Number(hunk[1]);
      // With no lines at head, git names the line before the removal.
      next = hunk[2] === "0" ? start + 1 : start;
      continue;
    }
    if (!inHunk) continue;
    if (text.startsWith("+")) {
      mark(next);
      next += 1;
      added += 1;
    } else if (text.startsWith("-")) {
      if (added > 0) closeBlock();
      removed += 1;
    } else if (text.startsWith(" ")) {
      closeBlock();
      next += 1;
    } else if (!text.startsWith("\\")) {
      // Anything else ends the hunks ("\ No newline at end of file" does not).
      closeBlock();
      inHunk = false;
    }
  }
  closeBlock();
  return [...lines].sort((a, b) => a - b);
};

/**
 * Whether git reaches the repository over https. Read as the config check reads it (the scheme
 * is case-insensitive), so `HTTPS://...` is https too.
 */
export const isHttpsUrl = (raw: string): boolean =>
  URL.canParse(raw) && new URL(raw).protocol === "https:";

/** The branch a task's commits are pushed to. The server chooses it; agents cannot. */
export const taskBranch = (taskId: string): string => `aiorg/${taskId}`;

const OBJECT_ID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
/** Upper bounds: the pack of one commit, and the text of everything a push publishes. */
const PACK_LIMIT = 200 * 1024 * 1024;
const LOG_LIMIT = 64 * 1024 * 1024;
/** Upper bound of one selected file read at the head of a push. */
const FILE_LIMIT = 8 * 1024 * 1024;
/** The modes of regular files in a git tree (the others are symlinks and submodules). */
const FILE_MODES = new Set(["100644", "100755"]);

interface Options {
  /** Changes an entry's owner without following symlinks. Tests replace it (they run as non-root). */
  readonly setOwner?: (path: string, uid: number, gid: number) => Promise<void>;
  readonly gitTimeoutMs?: { readonly network: number; readonly local: number };
  /**
   * Whether a process of a past run of the user may still be running (the agent user pool's
   * `leftBehind`: only a user taken out of the pool without its processes stopped).
   */
  readonly leftBehind: (uid: number) => Promise<boolean>;
  /**
   * Whether git that reads a worktree switches to the reader's user. Only tests, which run as
   * one non-root user, turn it off.
   */
  readonly switchUser?: boolean;
  /**
   * Issues the HTTP Authorization header value for cloning and fetching an https repository: an
   * installation token that may only read (ADR 0006 decision 1, ADR 0007 decision 1). Asked once
   * right before each clone-and-fetch; a failure fails them. Without it, or for a file:// URL,
   * clone and fetch carry no credentials.
   */
  readonly readAuthorization?: () => Promise<Result<string, string>>;
  /**
   * The git program for the runs that reach the remote (clone, fetch, push). Only tests replace
   * it, with a wrapper that records argv and environment.
   */
  readonly networkGit?: string;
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

/**
 * Added for the git that reads a worktree as the run's user to commit it (ADR 0007). The admin
 * dir is the server's, so ownership is not a reason to refuse; nothing signs; the index stays a
 * plain file in the scratch git dir.
 */
const READER_GIT_CONFIG = [
  "safe.directory=*",
  "core.trustctime=false",
  "core.checkStat=minimal",
  "commit.gpgSign=false",
  "core.untrackedCache=false",
  "core.splitIndex=false",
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

/** An OS user git runs as instead of the server (the run that the worktree is lent to). */
export interface GitUser {
  readonly uid: number;
  readonly gid: number;
}

interface GitRun {
  readonly args: readonly string[];
  readonly cwd: string;
  readonly timeoutMs: number;
  /** Added to the base environment (which holds none of the server's variables). */
  readonly env?: Readonly<Record<string, string>>;
  readonly user?: GitUser;
  readonly input?: string;
  /** Collects stdout up to this many bytes; more fails the run. Without it stdout is dropped. */
  readonly stdoutLimit?: number;
  /** The git program; `git` from the base PATH when absent. */
  readonly program?: string;
  /** Exit status 1 is a result too, not a failure (git merge-tree's "with conflicts"). */
  readonly exitOneIsResult?: boolean;
}

/**
 * Environment that makes one git send an HTTP Authorization header. The value goes in the
 * environment of that git only: argv is readable by every user, and `git -c` or the clone's
 * config would keep it where agents can read it.
 */
const credentialEnvironment = (authorization: string): Readonly<Record<string, string>> => ({
  GIT_CONFIG_COUNT: "1",
  GIT_CONFIG_KEY_0: "http.extraHeader",
  GIT_CONFIG_VALUE_0: `Authorization: ${authorization}`,
});

const BASE_PATH = "/usr/local/bin:/usr/bin:/bin";

/** `git <subcommand>`: the first word that is neither an option nor the value of -c / --git-dir. */
const describeGit = (args: readonly string[]): string =>
  `git ${
    args.find(
      (arg, index) =>
        !arg.startsWith("-") && args[index - 1] !== "--git-dir" && args[index - 1] !== "-c",
    ) ?? ""
  }`;

/** Starts git: argv without a shell, the fixed config, and nothing of the server's environment. */
const startGit = (run: GitRun, stdoutMode: "ignore" | "pipe") =>
  spawn(run.program ?? "git", [...SERVER_GIT_CONFIG.flatMap((pair) => ["-c", pair]), ...run.args], {
    cwd: run.cwd,
    env: {
      PATH: BASE_PATH,
      HOME: run.cwd,
      LC_ALL: "C",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_TERMINAL_PROMPT: "0",
      ...run.env,
    },
    ...(run.user === undefined ? {} : { uid: run.user.uid, gid: run.user.gid }),
    shell: false,
    stdio: [run.input === undefined ? "ignore" : "pipe", stdoutMode, "pipe"],
    timeout: run.timeoutMs,
    killSignal: "SIGKILL",
  });

/** Collects the end of a process's stderr and turns its exit into a Result. */
const settle = (
  child: ReturnType<typeof startGit>,
  command: string,
  stdout: () => Result<string, string>,
  exitOneIsResult = false,
): Promise<Result<string, string>> =>
  new Promise((resolve) => {
    let output = "";
    child.stderr?.on("data", (chunk: Buffer) => {
      output = (output + chunk.toString("utf8")).slice(-OUTPUT_TAIL);
    });
    child.on("error", (error) => {
      resolve(err(`${command} could not start: ${error.message}`));
    });
    child.on("close", (code, signal) => {
      if (code === 0 || (code === 1 && exitOneIsResult)) resolve(stdout());
      else {
        const how = signal ?? `exit ${String(code)}`;
        resolve(err(`${command} failed (${how}): ${output.trim()}`));
      }
    });
  });

/**
 * Runs git: as the server, unless a user is given (then git reads only what that user can).
 * Returns stdout when a limit for it is given.
 */
const git = (run: GitRun): Promise<Result<string, string>> => {
  const command = describeGit(run.args);
  const limit = run.stdoutLimit;
  const child = startGit(run, limit === undefined ? "ignore" : "pipe");
  const chunks: Buffer[] = [];
  let size = 0;
  let overflow = false;
  child.stdout?.on("data", (chunk: Buffer) => {
    size += chunk.length;
    if (limit !== undefined && size > limit) {
      overflow = true;
      child.kill("SIGKILL");
    } else chunks.push(chunk);
  });
  child.stdin?.on("error", () => undefined);
  child.stdin?.end(run.input);
  return settle(
    child,
    command,
    () => ok(Buffer.concat(chunks).toString("utf8")),
    run.exitOneIsResult,
  ).then((result) =>
    overflow ? err(`${command} printed more than ${String(limit)} bytes`) : result,
  );
};

/** Runs git for the server in the given directory; only success matters. */
const runGit = async (
  args: readonly string[],
  home: string,
  timeoutMs: number,
): Promise<Result<void, string>> => {
  const result = await git({ args, cwd: home, timeoutMs });
  return result.ok ? ok(undefined) : result;
};

/**
 * Pipes the stdout of one git (as `from.user`) into the stdin of another (as the server), with a
 * byte limit, so the server takes data, not files, from the user's side.
 */
const pipeGit = (from: GitRun, to: GitRun, limit: number): Promise<Result<void, string>> => {
  const producer = startGit(from, "pipe");
  const consumer = startGit({ ...to, input: "" }, "ignore");
  let size = 0;
  let overflow = false;
  consumer.stdin?.on("error", () => undefined);
  producer.stdin?.on("error", () => undefined);
  producer.stdin?.end(from.input);
  producer.stdout?.on("data", (chunk: Buffer) => {
    size += chunk.length;
    if (size > limit) {
      overflow = true;
      producer.kill("SIGKILL");
      consumer.kill("SIGKILL");
      return;
    }
    if (consumer.stdin?.write(chunk) === false) {
      producer.stdout?.pause();
      consumer.stdin.once("drain", () => producer.stdout?.resume());
    }
  });
  producer.stdout?.on("end", () => consumer.stdin?.end());
  const tooLarge = `the commit's objects are larger than ${String(limit)} bytes`;
  return Promise.all([
    settle(producer, describeGit(from.args), () => ok("")),
    settle(consumer, describeGit(to.args), () => ok("")),
  ]).then(([produced, consumed]) => {
    if (overflow) return err(tooLarge);
    if (!produced.ok) return produced;
    if (!consumed.ok) return consumed;
    return ok(undefined);
  });
};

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

  /** Runs git that reaches the remote, with the given credentials in its environment only. */
  const runNetworkGit = async (
    args: readonly string[],
    env: Readonly<Record<string, string>>,
  ): Promise<Result<void, string>> => {
    const result = await git({
      args,
      cwd: home,
      timeoutMs: timeouts.network,
      env,
      ...(options.networkGit === undefined ? {} : { program: options.networkGit }),
    });
    return result.ok ? ok(undefined) : result;
  };

  /**
   * Credentials for one clone-and-fetch: a read-only token's header for an https repository when
   * the Organization's App is configured, none otherwise (ADR 0006 decision 1).
   */
  const readCredentials = async (): Promise<Result<Readonly<Record<string, string>>, string>> => {
    if (options.readAuthorization === undefined || !isHttpsUrl(repository.url)) return ok({});
    const issued = await options.readAuthorization();
    // The error is the issuer's description; it never holds a token (none was issued).
    if (!issued.ok) return err(`cannot issue a token to read the repository: ${issued.error}`);
    return ok(credentialEnvironment(issued.value));
  };

  const ensureClone = async (
    credentials: Readonly<Record<string, string>>,
  ): Promise<Result<void, string>> => {
    try {
      await lstat(join(cloneDir, "HEAD"));
      return ok(undefined);
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
    const staging = join(home, `.${basename(cloneDir)}.cloning`);
    await rm(staging, { recursive: true, force: true });
    const cloned = await runNetworkGit(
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
      credentials,
    );
    if (!cloned.ok) {
      await rm(staging, { recursive: true, force: true });
      return cloned;
    }
    await rename(staging, cloneDir);
    return ok(undefined);
  };

  /**
   * Whether the remote has the task's branch: something was pushed for the task. Asked only when
   * a resumed task's worktree has to be created again.
   */
  const remoteHasTaskBranch = async (
    taskId: string,
    credentials: Readonly<Record<string, string>>,
  ): Promise<Result<boolean, string>> => {
    const listed = await git({
      args: [
        "--git-dir",
        cloneDir,
        "ls-remote",
        "--heads",
        "origin",
        `refs/heads/${taskBranch(taskId)}`,
      ],
      cwd: home,
      timeoutMs: timeouts.network,
      env: credentials,
      stdoutLimit: 64 * 1024,
      ...(options.networkGit === undefined ? {} : { program: options.networkGit }),
    });
    if (!listed.ok) return listed;
    // ls-remote matches the pattern at the end of a ref name; only the exact branch counts.
    const exact = `\trefs/heads/${taskBranch(taskId)}`;
    return ok(listed.value.split("\n").some((line) => line.endsWith(exact)));
  };

  const createWorktree = async (
    path: string,
    taskId: string,
    start: WorktreeStart,
  ): Promise<Result<void, string>> => {
    const credentials = await readCredentials();
    if (!credentials.ok) return credentials;
    const cloned = await ensureClone(credentials.value);
    if (!cloned.ok) return cloned;
    const branchRef = `refs/heads/${repository.branch}`;
    const refspecs = [`+${branchRef}:${branchRef}`];
    let from = branchRef;
    if (start !== "branch") {
      const pushed = await remoteHasTaskBranch(taskId, credentials.value);
      if (!pushed.ok) return pushed;
      if (pushed.value) {
        // The task's branch as it is public now (also when someone else pushed to it) becomes
        // the last pushed commit, so later pushes fast-forward it.
        const pushedRef = `refs/aiorg/pushed/${taskId}`;
        refspecs.push(`+refs/heads/${taskBranch(taskId)}:${pushedRef}`);
        from = pushedRef;
      } else if (start === "task-branch") {
        return err(`the task's branch ${taskBranch(taskId)} is not in the repository`);
      }
    }
    const fetched = await runNetworkGit(
      ["--git-dir", cloneDir, "fetch", "--no-tags", "origin", ...refspecs],
      credentials.value,
    );
    if (!fetched.ok) return fetched;
    // A directory left by an interrupted attempt is not a worktree git knows; start over.
    await rm(path, { recursive: true, force: true });
    await runGit(["--git-dir", cloneDir, "worktree", "prune"], home, timeouts.local);
    return runGit(
      ["--git-dir", cloneDir, "worktree", "add", "--detach", "--", path, from],
      home,
      timeouts.local,
    );
  };

  const prepare = (
    taskId: string,
    start: WorktreeStart = "branch",
  ): Promise<Result<TaskWorktree, WorktreeUnavailable>> =>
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
          const created = await createWorktree(path, taskId, start);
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

  const validTaskId = (taskId: string): boolean => TASK_ID.test(taskId) && !taskId.includes("..");

  /** Runs git as the server in the clone's parent; returns stdout. */
  const asServer = (args: readonly string[], stdoutLimit = 64 * 1024, timeoutMs = timeouts.local) =>
    git({ args, cwd: home, timeoutMs, stdoutLimit });

  const objectId = async (gitDir: string, revision: string): Promise<string | undefined> => {
    const result = await asServer([
      "--git-dir",
      gitDir,
      "rev-parse",
      "--verify",
      "--quiet",
      revision,
    ]);
    const id = result.ok ? result.value.trim() : "";
    return OBJECT_ID.test(id) ? id : undefined;
  };

  /**
   * The first commit of the task's branch that is not public yet comes after this one: the last
   * pushed commit if HEAD still descends from it, else where the task started from the branch.
   */
  const publishedStart = async (taskId: string, head: string): Promise<Result<string, string>> => {
    const pushed = await objectId(cloneDir, `refs/aiorg/pushed/${taskId}^{commit}`);
    if (pushed !== undefined) {
      const descends = await asServer([
        "--git-dir",
        cloneDir,
        "merge-base",
        "--is-ancestor",
        pushed,
        head,
      ]);
      if (descends.ok) return ok(pushed);
    }
    const merged = await asServer([
      "--git-dir",
      cloneDir,
      "merge-base",
      head,
      `refs/heads/${repository.branch}`,
    ]);
    if (!merged.ok) return merged;
    const base = merged.value.trim();
    return OBJECT_ID.test(base) ? ok(base) : err("git merge-base printed no commit id");
  };

  const isAncestor = async (ancestor: string, of: string): Promise<boolean> =>
    (await asServer(["--git-dir", cloneDir, "merge-base", "--is-ancestor", ancestor, of])).ok;

  /** The ref of the branch commit last merged into the task's worktree (updateBranch). */
  const mergedRef = (taskId: string): string => `refs/aiorg/merged/${taskId}`;

  /**
   * The branch commit updateBranch last merged into the task, if HEAD holds that merge and
   * `since` does not (so the merge is among the commits after `since`).
   */
  const mergedSince = async (
    taskId: string,
    head: string,
    since: string,
  ): Promise<string | undefined> => {
    const merged = await objectId(cloneDir, `${mergedRef(taskId)}^{commit}`);
    if (merged === undefined) return undefined;
    return (await isAncestor(merged, head)) && !(await isAncestor(merged, since))
      ? merged
      : undefined;
  };

  const updateBranch = (
    taskId: string,
    reader: WorktreeReader,
    author: CommitAuthor,
  ): Promise<Result<BranchUpdate, UpdateRefused>> =>
    inTurn(async () => {
      const failed = (reason: string) => err({ kind: "git-failed", reason } as const);
      if (!validTaskId(taskId)) return failed("task id cannot name a worktree");
      const adminDir = join(cloneDir, "worktrees", taskId);
      const head = await objectId(adminDir, "HEAD^{commit}");
      if (head === undefined) return failed("the task's worktree has no commit checked out");
      // Git reads and writes the worktree as the run's user, with a scratch index and object
      // dir in its home, as for a commit (never as the server in a tree the agent can change).
      const scratch = join(reader.home, `.aiorg-update-${randomUUID()}`);
      const user = options.switchUser === false ? undefined : { uid: reader.uid, gid: reader.gid };
      const readerRun = (args: readonly string[], extra?: Partial<GitRun>): GitRun => ({
        args: [...READER_GIT_CONFIG.flatMap((pair) => ["-c", pair]), ...args],
        cwd: reader.home,
        timeoutMs: timeouts.network,
        ...(user === undefined ? {} : { user }),
        env: {
          GIT_DIR: adminDir,
          GIT_WORK_TREE: join(worktreesDir, taskId),
          GIT_INDEX_FILE: join(scratch, "index"),
          GIT_OBJECT_DIRECTORY: join(scratch, "objects"),
          GIT_ALTERNATE_OBJECT_DIRECTORIES: join(cloneDir, "objects"),
        },
        ...extra,
      });
      const initialized = await git({
        args: ["init", "--quiet", "--bare", "--template=", scratch],
        cwd: reader.home,
        timeoutMs: timeouts.local,
        ...(user === undefined ? {} : { user }),
      });
      if (!initialized.ok) return failed(initialized.error);
      // Only a worktree whose changes are all committed is merged: the merge replaces its files.
      for (const args of [
        ["read-tree", head],
        ["add", "--all"],
      ]) {
        const step = await git(readerRun(args));
        if (!step.ok) return failed(step.error);
      }
      const written = await git(readerRun(["write-tree"], { stdoutLimit: 1024 }));
      if (!written.ok) return failed(written.error);
      if (written.value.trim() !== (await objectId(cloneDir, `${head}^{tree}`)))
        return err({ kind: "uncommitted-changes" } as const);

      const credentials = await readCredentials();
      if (!credentials.ok) return failed(credentials.error);
      const branchRef = `refs/heads/${repository.branch}`;
      const fetched = await runNetworkGit(
        ["--git-dir", cloneDir, "fetch", "--no-tags", "origin", `+${branchRef}:${branchRef}`],
        credentials.value,
      );
      if (!fetched.ok) return failed(fetched.error);
      const base = await objectId(cloneDir, `${branchRef}^{commit}`);
      if (base === undefined) return failed(`${repository.branch} has no commit`);
      if (await isAncestor(base, head)) return ok({ kind: "up-to-date", base } as const);

      // The merge is worked out in the server's clone, never in the worktree. Exit 1 means
      // conflicts: the tree then holds the conflicting files with conflict markers.
      const mergeTree = await git({
        args: [
          "--git-dir",
          cloneDir,
          "merge-tree",
          "--write-tree",
          "--name-only",
          "-z",
          "--no-messages",
          head,
          base,
        ],
        cwd: home,
        timeoutMs: timeouts.local,
        stdoutLimit: LOG_LIMIT,
        exitOneIsResult: true,
      });
      if (!mergeTree.ok) return failed(mergeTree.error);
      const [tree = "", ...paths] = mergeTree.value.split("\0");
      if (!OBJECT_ID.test(tree)) return failed("git merge-tree printed no tree id");
      const conflicts = [...new Set(paths.filter((path) => path !== ""))];
      const committed = await git({
        args: ["--git-dir", cloneDir, "commit-tree", "--no-gpg-sign", tree, "-p", head, "-p", base],
        cwd: home,
        timeoutMs: timeouts.local,
        env: {
          GIT_AUTHOR_NAME: author.name,
          GIT_AUTHOR_EMAIL: author.email,
          GIT_COMMITTER_NAME: author.name,
          GIT_COMMITTER_EMAIL: author.email,
        },
        input: `Merge branch '${repository.branch}' into ${taskBranch(taskId)}\n`,
        stdoutLimit: 1024,
      });
      if (!committed.ok) return failed(committed.error);
      const merge = committed.value.trim();
      if (!OBJECT_ID.test(merge)) return failed("git commit-tree printed no commit id");
      // Remembered before HEAD moves: it counts only once it is an ancestor of HEAD (mergedSince),
      // so a failure at any later step leaves the next push checked as a whole.
      const remembered = await runGit(
        ["--git-dir", cloneDir, "update-ref", mergedRef(taskId), base],
        home,
        timeouts.local,
      );
      if (!remembered.ok) return failed(remembered.error);
      // The files go to the merge commit as the run's user. A two-tree merge from HEAD (which
      // the scratch index matched above, with the files' stat data) writes only the files the
      // merge changes and removes those it removes, and refuses, rather than overwriting, a file
      // the run changed or created since the check (the run's tools may still be working).
      const checkedOut = await git(readerRun(["read-tree", "-m", "-u", head, merge]));
      if (!checkedOut.ok) return failed(checkedOut.error);
      const moved = await moveHead(adminDir, merge, head);
      if (!moved.ok) return failed(moved.error);
      return ok({ kind: "merged", commit: merge, base, conflicts } as const);
    });

  /** Moves the worktree's HEAD (and its index) from `from` to `to`; no files are touched. */
  const moveHead = async (adminDir: string, to: string, from: string) => {
    for (const args of [
      ["--git-dir", adminDir, "update-ref", "--no-deref", "HEAD", to, from],
      // Rebuilds the worktree's index from the commit (no files are read or written).
      ["--git-dir", adminDir, "read-tree", to],
    ]) {
      const step = await runGit(args, home, timeouts.local);
      if (!step.ok) return step;
    }
    return ok(undefined);
  };

  const commit = (
    taskId: string,
    reader: WorktreeReader,
    message: string,
    author: CommitAuthor,
    replaceUnpushed = false,
  ): Promise<Result<{ readonly commit: string; readonly parent: string }, CommitRefused>> =>
    inTurn(async () => {
      // The scratch git dir lives in the run's home, where the run's user writes anyway. Its
      // config is never read: GIT_DIR stays the server's admin dir (and the clone's config), and
      // only the index and objects go here. The server never removes it: a recursive delete by
      // root inside a home the run's user can change could be steered through a swapped-in
      // symlink (review F-0006). It holds one commit's new objects and an index, and goes when
      // the pool wipes the home as the run's user goes back.
      const scratch = join(reader.home, `.aiorg-commit-${randomUUID()}`);
      return commitIn(scratch, taskId, reader, message, author, replaceUnpushed);
    });

  const commitIn = async (
    scratch: string,
    taskId: string,
    reader: WorktreeReader,
    message: string,
    author: CommitAuthor,
    replaceUnpushed: boolean,
  ): Promise<Result<{ readonly commit: string; readonly parent: string }, CommitRefused>> => {
    const failed = (reason: string) => err({ kind: "git-failed", reason } as const);
    if (!validTaskId(taskId)) return failed("task id cannot name a worktree");
    const adminDir = join(cloneDir, "worktrees", taskId);
    const head = await objectId(adminDir, "HEAD^{commit}");
    if (head === undefined) return failed("the task's worktree has no commit checked out");
    const start = replaceUnpushed ? await publishedStart(taskId, head) : ok(head);
    if (!start.ok) return failed(start.error);
    const parent = start.value;
    // Replacing commits that include a merge of the branch keeps that merge: else the pull
    // request would conflict again (ADR 0008).
    const merged = replaceUnpushed ? await mergedSince(taskId, head, parent) : undefined;
    const parents = merged === undefined ? [parent] : [parent, merged];
    const user = options.switchUser === false ? undefined : { uid: reader.uid, gid: reader.gid };
    const readerRun = (args: readonly string[], extra?: Partial<GitRun>): GitRun => ({
      args: [...READER_GIT_CONFIG.flatMap((pair) => ["-c", pair]), ...args],
      cwd: reader.home,
      timeoutMs: timeouts.network,
      ...(user === undefined ? {} : { user }),
      env: {
        GIT_DIR: adminDir,
        GIT_WORK_TREE: join(worktreesDir, taskId),
        GIT_INDEX_FILE: join(scratch, "index"),
        GIT_OBJECT_DIRECTORY: join(scratch, "objects"),
        GIT_ALTERNATE_OBJECT_DIRECTORIES: join(cloneDir, "objects"),
      },
      ...extra,
    });
    const initialized = await git({
      args: ["init", "--quiet", "--bare", "--template=", scratch],
      cwd: reader.home,
      timeoutMs: timeouts.local,
      ...(user === undefined ? {} : { user }),
    });
    if (!initialized.ok) return failed(initialized.error);
    for (const args of [
      ["read-tree", head],
      ["add", "--all"],
    ]) {
      const step = await git(readerRun(args));
      if (!step.ok) return failed(step.error);
    }
    const written = await git(readerRun(["write-tree"], { stdoutLimit: 1024 }));
    if (!written.ok) return failed(written.error);
    const tree = written.value.trim();
    if (!OBJECT_ID.test(tree)) return failed("git write-tree printed no tree id");
    if (tree === (await objectId(cloneDir, `${parent}^{tree}`))) {
      if (parent === head) return err({ kind: "no-changes" });
      // Replacing, and the worktree is back to the last public commit: the unpushed commits
      // are dropped and nothing new is made (else a refused commit could never be removed).
      const moved = await moveHead(adminDir, parent, head);
      return moved.ok ? ok({ commit: parent, parent }) : failed(moved.error);
    }
    const identity = {
      GIT_AUTHOR_NAME: author.name,
      GIT_AUTHOR_EMAIL: author.email,
      GIT_COMMITTER_NAME: author.name,
      GIT_COMMITTER_EMAIL: author.email,
    };
    const base = readerRun([]);
    const committed = await git(
      readerRun(["commit-tree", "--no-gpg-sign", tree, ...parents.flatMap((id) => ["-p", id])], {
        env: { ...base.env, ...identity },
        input: `${message}\n`,
        stdoutLimit: 1024,
      }),
    );
    if (!committed.ok) return failed(committed.error);
    const created = committed.value.trim();
    if (!OBJECT_ID.test(created)) return failed("git commit-tree printed no commit id");
    // The server takes only a pack of the new objects, through a pipe, and checks it.
    const imported = await pipeGit(
      readerRun(["pack-objects", "--stdout", "--revs", "--quiet"], {
        input: `${created}\n${parents.map((id) => `^${id}\n`).join("")}`,
      }),
      {
        args: ["--git-dir", cloneDir, "unpack-objects", "-q", "--strict"],
        cwd: home,
        timeoutMs: timeouts.network,
      },
      PACK_LIMIT,
    );
    if (!imported.ok) return failed(imported.error);
    const header = await asServer(["--git-dir", cloneDir, "cat-file", "commit", created]);
    if (!header.ok) return failed(header.error);
    const lines = header.value.split("\n");
    const madeParents = lines
      .filter((line) => line.startsWith("parent "))
      .map((line) => line.slice(7));
    if (
      lines[0] !== `tree ${tree}` ||
      madeParents.length !== parents.length ||
      madeParents.some((id, index) => id !== parents[index])
    )
      return failed("the imported commit is not the one the worktree's changes made");
    const connected = await asServer(
      ["--git-dir", cloneDir, "rev-list", "--objects", created, "--not", ...parents],
      LOG_LIMIT,
    );
    if (!connected.ok) return failed(connected.error);
    const moved = await moveHead(adminDir, created, head);
    return moved.ok ? ok({ commit: created, parent }) : failed(moved.error);
  };

  /** The lines of the path that differ between base and head (see ChangedLines). */
  const readChangedLines = async (
    base: string,
    head: string,
    path: string,
  ): Promise<Result<readonly number[], string>> => {
    const patch = await asServer(
      [
        // The path is a path, never a pattern.
        "--literal-pathspecs",
        "--git-dir",
        cloneDir,
        "diff",
        "--unified=0",
        "--text",
        "--no-ext-diff",
        "--no-textconv",
        "--no-color",
        "--no-renames",
        base,
        head,
        "--",
        path,
      ],
      LOG_LIMIT,
    );
    if (!patch.ok) return patch;
    return ok(changedLinesInPatch(patch.value));
  };

  /** Reads the files changed between base and head that `select` picks, as they are at head. */
  const readChangedFiles = async (
    base: string,
    head: string,
    select: (path: string) => boolean,
  ): Promise<Result<readonly ChangedFile[], string>> => {
    // -z: paths come as they are, never quoted. Without renames a moved file is a deletion and an
    // addition, so a file moved into a selected directory is read.
    const raw = await asServer(
      ["--git-dir", cloneDir, "diff", "--raw", "-z", "--no-renames", "--no-abbrev", base, head],
      LOG_LIMIT,
    );
    if (!raw.ok) return raw;
    const fields = raw.value.split("\0");
    const files: ChangedFile[] = [];
    for (let index = 0; index + 1 < fields.length; index += 2) {
      // ":<old mode> <new mode> <old id> <new id> <status>", then the path.
      const [oldMode, newMode, , newId, status] = (fields[index] ?? "").split(" ");
      const path = fields[index + 1] ?? "";
      if (status === "D" || !select(path)) continue;
      if (newMode === undefined || !FILE_MODES.has(newMode)) {
        files.push({ kind: "not-a-file", path });
        continue;
      }
      if (newId === undefined || !OBJECT_ID.test(newId))
        return err(`git diff printed no object id for ${path}`);
      const content = await asServer(
        ["--git-dir", cloneDir, "cat-file", "blob", newId],
        FILE_LIMIT,
      );
      if (!content.ok) return content;
      // The old mode follows the leading colon.
      const wasFile = status !== "A" && FILE_MODES.has((oldMode ?? "").slice(1));
      if (!wasFile) {
        files.push({ kind: "file", path, content: content.value, changed: { kind: "new-file" } });
        continue;
      }
      const lines = await readChangedLines(base, head, path);
      if (!lines.ok) return lines;
      files.push({
        kind: "file",
        path,
        content: content.value,
        changed: { kind: "lines", lines: lines.value },
      });
    }
    return ok(files);
  };

  const changesToPush = (
    taskId: string,
    selectFiles?: (path: string) => boolean,
  ): Promise<Result<ChangesToPush, PushRefused>> =>
    inTurn(async () => {
      const failed = (reason: string) => err({ kind: "git-failed", reason } as const);
      if (!validTaskId(taskId)) return failed("task id cannot name a worktree");
      const head = await objectId(join(cloneDir, "worktrees", taskId), "HEAD^{commit}");
      if (head === undefined) return failed("the task's worktree has no commit checked out");
      const start = await publishedStart(taskId, head);
      if (!start.ok) return failed(start.error);
      const base = start.value;
      if (base === head) return err({ kind: "nothing-to-push" });
      // A merge of the branch (updateBranch) brings the branch's own commits, which are public
      // already: they are left out of what is checked.
      const merged = await mergedSince(taskId, head, base);
      const log = await asServer(
        [
          // Paths as they are (UTF-8), not octal escapes, so terms in file names are found.
          "-c",
          "core.quotePath=false",
          "--git-dir",
          cloneDir,
          "log",
          "--reverse",
          "--patch",
          // A merge commit shows what it changed beyond merging its parents by itself (the
          // resolution of conflicts); without this, git log shows no patch for a merge at all.
          "--diff-merges=remerge",
          "--text",
          "--no-ext-diff",
          "--no-textconv",
          "--no-color",
          "--no-renames",
          "--unified=0",
          "--format=commit %H%n%w(0,4,4)%B",
          `${base}..${head}`,
          ...(merged === undefined ? [] : ["--not", merged]),
        ],
        LOG_LIMIT,
      );
      if (!log.ok) return failed(log.error);
      if (selectFiles === undefined)
        return ok({ head, base, log: log.value, files: [], updatedPaths: [] });
      const files = await readChangedFiles(base, head, selectFiles);
      if (!files.ok) return failed(files.error);
      // Deleted paths too (readChangedFiles reads only files present at head): removing a
      // workflow is a workflow change for GitHub as well.
      const allPaths = await asServer(
        ["--git-dir", cloneDir, "diff", "--name-only", "-z", "--no-renames", base, head],
        LOG_LIMIT,
      );
      if (!allPaths.ok) return failed(allPaths.error);
      const updatedPaths = allPaths.value
        .split("\0")
        .filter((path) => path !== "" && selectFiles(path));
      if (merged === undefined)
        return ok({ head, base, log: log.value, files: files.value, updatedPaths });
      // A file as the merged branch has it is public already; only the task's own versions count.
      const ownPaths = await asServer(
        ["--git-dir", cloneDir, "diff", "--name-only", "-z", "--no-renames", merged, head],
        LOG_LIMIT,
      );
      if (!ownPaths.ok) return failed(ownPaths.error);
      const own = new Set(ownPaths.value.split("\0"));
      const kept = files.value.filter((file) => own.has(file.path));
      return ok({ head, base, log: log.value, files: kept, updatedPaths });
    });

  const push = (
    taskId: string,
    head: string,
    authorization: string | undefined,
  ): Promise<Result<{ readonly branch: string; readonly commit: string }, PushRefused>> =>
    inTurn(async () => {
      const failed = (reason: string) => err({ kind: "git-failed", reason } as const);
      if (!validTaskId(taskId) || !OBJECT_ID.test(head)) return failed("invalid task or commit");
      // Only what changesToPush listed and the caller checked may go out, and only while it is
      // still the worktree's HEAD: a commit replaced in between would leave the recorded push
      // off HEAD's history and every later push non-fast-forward.
      const current = await objectId(join(cloneDir, "worktrees", taskId), "HEAD^{commit}");
      if (current !== head) return failed("the task's commits changed while pushing; push again");
      const branch = taskBranch(taskId);
      const pushed = await runNetworkGit(
        ["--git-dir", cloneDir, "push", "--quiet", repository.url, `${head}:refs/heads/${branch}`],
        authorization === undefined ? {} : credentialEnvironment(authorization),
      );
      if (!pushed.ok) return failed(pushed.error);
      const recorded = await runGit(
        ["--git-dir", cloneDir, "update-ref", `refs/aiorg/pushed/${taskId}`, head],
        home,
        timeouts.local,
      );
      if (!recorded.ok) return failed(recorded.error);
      return ok({ branch, commit: head });
    });

  const pushedCommit = (taskId: string): Promise<string | undefined> =>
    validTaskId(taskId)
      ? objectId(cloneDir, `refs/aiorg/pushed/${taskId}^{commit}`)
      : Promise.resolve(undefined);

  return {
    prepare,
    lend,
    takeBack,
    removeExcept,
    commit,
    updateBranch,
    changesToPush,
    push,
    pushedCommit,
  };
};
