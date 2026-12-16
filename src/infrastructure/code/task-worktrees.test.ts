import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { agentGitEnvironment, taskWorktrees, type TaskWorktree } from "./task-worktrees.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const git = (args: readonly string[], env: NodeJS.ProcessEnv = {}) => {
  const result = spawnSync("git", args, {
    encoding: "utf8",
    env: {
      PATH: process.env["PATH"],
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      ...env,
    },
  });
  return { code: result.status, out: result.stdout, err: result.stderr };
};

const commit = (repo: string, message: string) => {
  const config = ["-c", "user.name=t", "-c", "user.email=t@example.invalid"];
  expect(git(["-C", repo, "add", "-A"]).code).toBe(0);
  expect(git(["-C", repo, ...config, "commit", "-q", "-m", message]).code).toBe(0);
};

const setup = () => {
  const root = mkdtempSync(join(tmpdir(), "worktrees-"));
  dirs.push(root);
  const upstream = join(root, "upstream");
  mkdirSync(upstream);
  expect(git(["init", "-q", "-b", "main", upstream]).code).toBe(0);
  writeFileSync(join(upstream, "README.md"), "hello\n");
  commit(upstream, "init");
  const owners: { path: string; uid: number }[] = [];
  const repository = {
    url: `file://${upstream}`,
    branch: "main",
    cloneDir: join(root, "box", "code", "repo.git"),
    worktreesDir: join(root, "box", "worktrees"),
  };
  const leftBehind = new Set<number>();
  const worktrees = taskWorktrees(repository, {
    setOwner: (path, uid) => {
      owners.push({ path, uid });
      return Promise.resolve();
    },
    leftBehind: (uid) => Promise.resolve(leftBehind.has(uid)),
  });
  return { root, upstream, repository, worktrees, owners, leftBehind };
};

const prepared = async (
  worktrees: ReturnType<typeof setup>["worktrees"],
  taskId: string,
): Promise<TaskWorktree> => {
  const result = await worktrees.prepare(taskId);
  if (!result.ok) throw new Error(result.error.reason);
  return result.value;
};

it("clones on first use and checks out the branch for the task, private to the server", async () => {
  const { repository, worktrees } = setup();
  const worktree = await prepared(worktrees, "task-1");
  expect(worktree).toEqual({
    path: join(repository.worktreesDir, "task-1"),
    gitDir: join(repository.cloneDir, "worktrees", "task-1"),
  });
  expect(readFileSync(join(worktree.path, "README.md"), "utf8")).toBe("hello\n");
  expect(statSync(worktree.path).mode & 0o777).toBe(0o700);
  expect(statSync(repository.worktreesDir).mode & 0o777).toBe(0o711);
  expect(existsSync(join(repository.cloneDir, "HEAD"))).toBe(true);
});

it("starts a new task from the latest branch but keeps a resumed task's edits", async () => {
  const { upstream, worktrees } = setup();
  const first = await prepared(worktrees, "task-1");
  writeFileSync(join(first.path, "README.md"), "edited\n");
  writeFileSync(join(upstream, "README.md"), "newer\n");
  commit(upstream, "newer");
  const resumed = await prepared(worktrees, "task-1");
  expect(resumed).toEqual(first);
  expect(readFileSync(join(resumed.path, "README.md"), "utf8")).toBe("edited\n");
  const second = await prepared(worktrees, "task-2");
  expect(readFileSync(join(second.path, "README.md"), "utf8")).toBe("newer\n");
});

it("prepares worktrees of concurrent tasks one at a time", async () => {
  const { worktrees } = setup();
  const results = await Promise.all(["a", "b", "c"].map((id) => worktrees.prepare(id)));
  expect(results.map((result) => result.ok)).toEqual([true, true, true]);
});

it.each(["", ".", "..", "a/b", "../x", "-x", ".hidden", "a..b"])(
  "refuses the task id %j as a path",
  async (taskId) => {
    const { worktrees } = setup();
    expect(await worktrees.prepare(taskId)).toMatchObject({
      ok: false,
      error: { kind: "worktree-unavailable" },
    });
  },
);

it("reports git's failure when the repository cannot be cloned", async () => {
  const { root } = setup();
  const worktrees = taskWorktrees(
    {
      url: `file://${join(root, "missing")}`,
      branch: "main",
      cloneDir: join(root, "c.git"),
      worktreesDir: join(root, "w"),
    },
    { leftBehind: () => Promise.resolve(false) },
  );
  const result = await worktrees.prepare("task-1");
  expect(result).toMatchObject({ ok: false, error: { kind: "worktree-unavailable" } });
  expect(!result.ok && result.error.reason).toMatch(/git clone failed/);
  expect(existsSync(join(root, "c.git"))).toBe(false);
});

it("lends every entry except shared hard links and takes back only the top directory", async () => {
  const { root, worktrees, owners } = setup();
  const worktree = await prepared(worktrees, "task-1");
  mkdirSync(join(worktree.path, "sub"));
  writeFileSync(join(worktree.path, "sub", "file"), "x");
  const outside = join(root, "outside");
  writeFileSync(outside, "context");
  linkSync(outside, join(worktree.path, "linked"));
  symlinkSync("/etc/passwd", join(worktree.path, "link"));
  owners.length = 0;
  await worktrees.lend(worktree, 61001);
  const lent = owners.filter((entry) => entry.uid === 61001).map((entry) => entry.path);
  expect(lent).toContain(join(worktree.path, "sub"));
  expect(lent).toContain(join(worktree.path, "sub", "file"));
  expect(lent).toContain(join(worktree.path, "README.md"));
  expect(lent).toContain(join(worktree.path, "link"));
  expect(lent).not.toContain(join(worktree.path, "linked"));
  expect(lent.at(-1)).toBe(worktree.path);
  owners.length = 0;
  await worktrees.takeBack(worktree);
  expect(owners).toEqual([{ path: worktree.path, uid: process.geteuid?.() }]);
  expect(statSync(worktree.path).mode & 0o777).toBe(0o700);
});

it("does not lend while an earlier borrower of the worktree may still be running", async () => {
  const { worktrees, owners, leftBehind } = setup();
  const worktree = await prepared(worktrees, "task-1");
  await worktrees.lend(worktree, 61001);
  await worktrees.takeBack(worktree);
  // The resumed run's lend: 61001 went back to the pool cleaned and may now run another
  // task's agent (the curator woken by the same decision). That is no reason to refuse.
  await worktrees.lend(worktree, 61002);
  await worktrees.takeBack(worktree);
  // 61001 was taken out of the pool with a process left running: refuse from now on.
  leftBehind.add(61001);
  owners.length = 0;
  await expect(worktrees.lend(worktree, 61003)).rejects.toThrow(/may still be running/);
  expect(owners).toEqual([]);
  // Another task's worktree was never lent to 61001.
  const other = await prepared(worktrees, "task-2");
  await worktrees.lend(other, 61003);
  expect(owners.at(-1)).toEqual({ path: other.path, uid: 61003 });
});

it("refuses a clone whose directory others can write", async () => {
  const { repository, worktrees } = setup();
  await prepared(worktrees, "task-1");
  chmodSync(dirname(repository.cloneDir), 0o777);
  expect(await worktrees.prepare("task-2")).toMatchObject({
    ok: false,
    error: { reason: expect.stringMatching(/Unsafe directory of the clone/) as unknown },
  });
  chmodSync(dirname(repository.cloneDir), 0o755);
  chmodSync(repository.cloneDir, 0o777);
  expect(await worktrees.prepare("task-2")).toMatchObject({
    ok: false,
    error: { reason: expect.stringMatching(/Unsafe clone/) as unknown },
  });
});

it("refuses to lend to root", async () => {
  const { worktrees } = setup();
  const worktree = await prepared(worktrees, "task-1");
  await expect(worktrees.lend(worktree, 0)).rejects.toThrow();
});

it("removes every worktree except those kept, and git forgets them", async () => {
  const { repository, worktrees } = setup();
  const kept = await prepared(worktrees, "kept");
  const gone = await prepared(worktrees, "gone");
  await worktrees.removeExcept(new Set(["kept"]));
  expect(existsSync(kept.path)).toBe(true);
  expect(existsSync(gone.path)).toBe(false);
  expect(existsSync(gone.gitDir)).toBe(false);
  const list = git(["--git-dir", repository.cloneDir, "worktree", "list"]);
  expect(list.out).toContain(kept.path);
  expect(list.out).not.toContain(gone.path);
});

it("does nothing at startup before any worktree exists", async () => {
  const { worktrees } = setup();
  await expect(worktrees.removeExcept(new Set())).resolves.toBeUndefined();
});

it("points the agent's git at the server's git dir, whatever the worktree's .git file says", async () => {
  const { root, worktrees } = setup();
  const worktree = await prepared(worktrees, "task-1");
  writeFileSync(join(worktree.path, "README.md"), "hello\nchanged\n");
  writeFileSync(join(worktree.path, "added.txt"), "new\n");
  // A planted git dir whose config would run a command if git used it.
  const evil = join(worktree.path, "evil");
  mkdirSync(evil);
  const trap = join(root, "trap");
  writeFileSync(
    join(evil, "config"),
    `[core]\n\tfsmonitor = touch ${trap}\n\thooksPath = ${root}\n`,
  );
  writeFileSync(join(worktree.path, ".git"), `gitdir: ${evil}\n`);
  const env = agentGitEnvironment(worktree);
  expect(env).toMatchObject({
    AIORG_WORKTREE: worktree.path,
    GIT_DIR: worktree.gitDir,
    GIT_WORK_TREE: worktree.path,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
  });
  const status = git(["status", "--porcelain"], env);
  expect(status.code).toBe(0);
  expect(status.out).toContain(" M README.md");
  expect(status.out).toContain("?? added.txt");
  const diff = git(["diff"], env);
  expect(diff.out).toContain("+changed");
  expect(existsSync(trap)).toBe(false);
});
