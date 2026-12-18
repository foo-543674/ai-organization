import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { findInPushedLog } from "./published-content.js";
import {
  agentGitEnvironment,
  changedLinesInPatch,
  isHttpsUrl,
  taskWorktrees,
  type TaskWorktree,
} from "./task-worktrees.js";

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
    switchUser: false,
  });
  const home = join(root, "home");
  mkdirSync(home, { mode: 0o700 });
  return { root, upstream, repository, worktrees, owners, leftBehind, home };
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

describe("isHttpsUrl", () => {
  it("reads the scheme as the config check does, whatever its case", () => {
    expect(isHttpsUrl("https://github.com/o/r.git")).toBe(true);
    expect(isHttpsUrl("HTTPS://github.com/o/r.git")).toBe(true);
    expect(isHttpsUrl("file:///srv/repo")).toBe(false);
    expect(isHttpsUrl("http://github.com/o/r.git")).toBe(false);
    expect(isHttpsUrl("not a url")).toBe(false);
  });
});

describe("cloning and fetching with the App's read token (ADR 0006 decision 1)", () => {
  const HTTPS_URL = "https://example.invalid/org/repo.git";
  const TOKEN = "Basic c2VjcmV0LXRva2Vu";
  const realGit = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();

  interface NetworkRun {
    readonly argv: string;
    readonly header: string;
  }

  /**
   * Worktrees whose clone, fetch and push go through a wrapper of git that records argv and the
   * config passed in the environment, then runs git with the https URL swapped for the upstream
   * on disk (no network in tests).
   */
  const networkSetup = (
    url: (upstream: string) => string,
    readAuthorization?: () => Promise<{ ok: true; value: string } | { ok: false; error: string }>,
  ) => {
    const base = setup();
    const log = join(base.root, "network.log");
    const wrapper = join(base.root, "git-wrapper");
    writeFileSync(
      wrapper,
      [
        "#!/bin/sh",
        "{",
        "  printf 'argv'",
        '  for arg in "$@"; do printf \' %s\' "$arg"; done',
        '  printf \'\\nheader %s=%s\\n\' "${GIT_CONFIG_KEY_0-}" "${GIT_CONFIG_VALUE_0-}"',
        `} >> '${log}'`,
        "first=1",
        'for arg in "$@"; do',
        '  if [ "$first" = 1 ]; then set --; first=0; fi',
        `  if [ "$arg" = '${HTTPS_URL}' ]; then arg='file://${base.upstream}'; fi`,
        '  set -- "$@" "$arg"',
        "done",
        `exec '${realGit}' "$@"`,
        "",
      ].join("\n"),
    );
    chmodSync(wrapper, 0o755);
    const repository = { ...base.repository, url: url(base.upstream) };
    const issued: number[] = [];
    const worktrees = taskWorktrees(repository, {
      setOwner: () => Promise.resolve(),
      leftBehind: () => Promise.resolve(false),
      switchUser: false,
      networkGit: wrapper,
      ...(readAuthorization === undefined
        ? {}
        : {
            readAuthorization: () => {
              issued.push(issued.length + 1);
              return readAuthorization();
            },
          }),
    });
    const runs = (): NetworkRun[] => {
      if (!existsSync(log)) return [];
      const lines = readFileSync(log, "utf8").trimEnd().split("\n");
      const result: NetworkRun[] = [];
      for (let index = 0; index + 1 < lines.length; index += 2)
        result.push({ argv: lines[index] ?? "", header: lines[index + 1] ?? "" });
      return result;
    };
    const subcommand = (run: NetworkRun) =>
      run.argv.includes(" clone ") ? "clone" : run.argv.includes(" fetch ") ? "fetch" : "other";
    return { ...base, repository, worktrees, issued, runs, subcommand };
  };

  it("sends a read token's header with the clone and every fetch of an https repository", async () => {
    const s = networkSetup(
      () => HTTPS_URL,
      () => Promise.resolve({ ok: true, value: TOKEN }),
    );
    const first = await prepared(s.worktrees, "task-1");
    expect(readFileSync(join(first.path, "README.md"), "utf8")).toBe("hello\n");
    await prepared(s.worktrees, "task-2");

    const runs = s.runs();
    expect(runs.map(s.subcommand)).toEqual(["clone", "fetch", "fetch"]);
    for (const run of runs)
      expect(run.header).toBe(`header http.extraHeader=Authorization: ${TOKEN}`);
    // One token per clone-and-fetch, asked for each new worktree.
    expect(s.issued).toEqual([1, 2]);
  });

  it("leaves the token out of git's argv and the clone's config", async () => {
    const s = networkSetup(
      () => HTTPS_URL,
      () => Promise.resolve({ ok: true, value: TOKEN }),
    );
    await prepared(s.worktrees, "task-1");
    const runs = s.runs();
    expect(runs.length).toBeGreaterThan(0);
    for (const run of runs) expect(run.argv).not.toContain("c2VjcmV0LXRva2Vu");
    const config = readFileSync(join(s.repository.cloneDir, "config"), "utf8");
    expect(config).not.toContain("c2VjcmV0LXRva2Vu");
    expect(config).not.toMatch(/extraHeader/i);
  });

  it("carries no credentials without the App, nor for a file:// repository", async () => {
    const withoutApp = networkSetup(() => HTTPS_URL);
    await prepared(withoutApp.worktrees, "task-1");
    expect(withoutApp.runs().map((run) => run.header)).toEqual(["header =", "header ="]);

    const local = networkSetup(
      (upstream) => `file://${upstream}`,
      () => Promise.resolve({ ok: true, value: TOKEN }),
    );
    await prepared(local.worktrees, "task-1");
    expect(local.runs().map((run) => run.header)).toEqual(["header =", "header ="]);
    expect(local.issued).toEqual([]);
  });

  it("creates no worktree when the token cannot be issued, before or after the clone exists", async () => {
    let fail = true;
    const s = networkSetup(
      () => HTTPS_URL,
      () =>
        Promise.resolve(
          fail
            ? { ok: false, error: "issuing an installation token: HTTP 401" }
            : { ok: true, value: TOKEN },
        ),
    );
    const refused = await s.worktrees.prepare("task-1");
    expect(refused).toEqual({
      ok: false,
      error: {
        kind: "worktree-unavailable",
        reason:
          "cannot issue a token to read the repository: issuing an installation token: HTTP 401",
      },
    });
    expect(s.runs()).toEqual([]);
    expect(existsSync(s.repository.cloneDir)).toBe(false);
    expect(existsSync(join(s.repository.worktreesDir, "task-1"))).toBe(false);

    fail = false;
    await prepared(s.worktrees, "task-1");
    fail = true;
    const later = await s.worktrees.prepare("task-2");
    expect(later).toMatchObject({ ok: false, error: { kind: "worktree-unavailable" } });
    expect(s.runs().map(s.subcommand)).toEqual(["clone", "fetch"]);
    expect(existsSync(join(s.repository.worktreesDir, "task-2"))).toBe(false);
  });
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

describe("publishing a task's changes (ADR 0007)", () => {
  const author = { name: "aiorg[bot]", email: "1+aiorg[bot]@users.noreply.github.com" };
  const reader = (home: string) => ({ uid: 61001, gid: 61001, home });
  const unwrap = <T>(result: { ok: true; value: T } | { ok: false; error: unknown }): T => {
    if (!result.ok) throw new Error(JSON.stringify(result.error));
    return result.value;
  };

  it("commits every change of the worktree on top of its HEAD and leaves git status clean", async () => {
    const { upstream, worktrees, home } = setup();
    writeFileSync(join(upstream, ".gitignore"), "ignored.txt\n");
    writeFileSync(join(upstream, "ignored.txt"), "tracked although ignored\n");
    writeFileSync(join(upstream, "gone.txt"), "to be deleted\n");
    expect(git(["-C", upstream, "add", "-f", "ignored.txt"]).code).toBe(0);
    commit(upstream, "more files");
    const worktree = await prepared(worktrees, "task-1");
    const before = git(["rev-parse", "HEAD"], agentGitEnvironment(worktree)).out.trim();
    writeFileSync(join(worktree.path, "README.md"), "hello\nchanged\n");
    writeFileSync(join(worktree.path, "added.txt"), "new\n");
    rmSync(join(worktree.path, "gone.txt"));
    writeFileSync(join(worktree.path, "ignored-new.txt"), "x\n");
    writeFileSync(join(worktree.path, ".gitignore"), "ignored.txt\nignored-new.txt\n");

    const made = unwrap(
      await worktrees.commit("task-1", reader(home), "[fix] Change the readme\n\nBody", author),
    );
    expect(made.parent).toBe(before);
    const env = agentGitEnvironment(worktree);
    expect(git(["rev-parse", "HEAD"], env).out.trim()).toBe(made.commit);
    expect(git(["status", "--porcelain"], env).out).toBe("");
    const files = git(["ls-tree", "-r", "--name-only", "HEAD"], env).out.split("\n");
    expect(files).toEqual(
      expect.arrayContaining(["README.md", "added.txt", "ignored.txt", ".gitignore"]),
    );
    expect(files).not.toContain("gone.txt");
    expect(files).not.toContain("ignored-new.txt");
    const shown = git(["log", "-1", "--format=%an <%ae>%n%cn <%ce>%n%B", "HEAD"], env).out;
    expect(shown).toBe(
      `${author.name} <${author.email}>\n${author.name} <${author.email}>\n[fix] Change the readme\n\nBody\n\n`,
    );
  });

  it("refuses to commit when nothing changed", async () => {
    const { worktrees, home } = setup();
    await prepared(worktrees, "task-1");
    expect(await worktrees.commit("task-1", reader(home), "m", author)).toEqual({
      ok: false,
      error: { kind: "no-changes" },
    });
  });

  it("runs nothing the worktree plants: a rewritten .git file and a filter in .gitattributes", async () => {
    const { root, worktrees, home } = setup();
    const worktree = await prepared(worktrees, "task-1");
    const trap = join(root, "trap");
    const evil = join(worktree.path, "evil");
    mkdirSync(evil);
    writeFileSync(
      join(evil, "config"),
      `[core]\n\tfsmonitor = touch ${trap}\n\thooksPath = ${root}\n[filter "x"]\n\tclean = touch ${trap}\n`,
    );
    writeFileSync(join(worktree.path, ".git"), `gitdir: ${evil}\n`);
    writeFileSync(join(worktree.path, ".gitattributes"), "* filter=x\n");
    writeFileSync(join(home, ".gitconfig"), `[filter "x"]\n\tclean = touch ${trap}\n`);
    writeFileSync(join(worktree.path, "README.md"), "changed\n");
    unwrap(await worktrees.commit("task-1", reader(home), "m", author));
    expect(existsSync(trap)).toBe(false);
  });

  it("lists what a push would publish, then pushes the task's branch fast-forward only", async () => {
    const { upstream, worktrees, home } = setup();
    const worktree = await prepared(worktrees, "task-1");
    expect(await worktrees.changesToPush("task-1")).toEqual({
      ok: false,
      error: { kind: "nothing-to-push" },
    });
    writeFileSync(join(worktree.path, "README.md"), "hello\n- a line starting with a dash\n");
    const first = unwrap(
      await worktrees.commit("task-1", reader(home), "[docs] Subject\n\n- bullet", author),
    );
    const changes = unwrap(await worktrees.changesToPush("task-1"));
    expect(changes.head).toBe(first.commit);
    expect(changes.log).toContain(`commit ${first.commit}\n    [docs] Subject\n`);
    expect(changes.log).toContain("\n    - bullet\n");
    expect(changes.log).toContain("+++ b/README.md\n");
    expect(changes.log).toContain("\n+- a line starting with a dash\n");
    expect(changes.log).not.toContain("\n hello\n");

    expect(unwrap(await worktrees.push("task-1", changes.head, undefined))).toEqual({
      branch: "aiorg/task-1",
      commit: first.commit,
    });
    expect(git(["-C", upstream, "rev-parse", "aiorg/task-1"]).out.trim()).toBe(first.commit);
    expect(await worktrees.pushedCommit("task-1")).toBe(first.commit);

    writeFileSync(join(worktree.path, "second.txt"), "2\n");
    const second = unwrap(await worktrees.commit("task-1", reader(home), "second", author));
    const next = unwrap(await worktrees.changesToPush("task-1"));
    // What is already pushed is public; only the commits after it are listed.
    expect(next.base).toBe(first.commit);
    expect(next.log).not.toContain(`commit ${first.commit}`);
    expect(next.log).toContain(`commit ${second.commit}`);
    unwrap(await worktrees.push("task-1", next.head, undefined));
    expect(git(["-C", upstream, "rev-parse", "aiorg/task-1"]).out.trim()).toBe(second.commit);
  });

  it("replaces the commits not yet pushed with one commit when asked", async () => {
    const { worktrees, home } = setup();
    const worktree = await prepared(worktrees, "task-1");
    writeFileSync(join(worktree.path, "a.txt"), "a\n");
    const pushed = unwrap(await worktrees.commit("task-1", reader(home), "pushed", author));
    unwrap(await worktrees.push("task-1", pushed.commit, undefined));
    writeFileSync(join(worktree.path, "b.txt"), "bad\n");
    unwrap(await worktrees.commit("task-1", reader(home), "bad message", author));
    writeFileSync(join(worktree.path, "b.txt"), "good\n");
    const replaced = unwrap(
      await worktrees.commit("task-1", reader(home), "clean message", author, true),
    );
    expect(replaced.parent).toBe(pushed.commit);
    const changes = unwrap(await worktrees.changesToPush("task-1"));
    expect(changes.log).not.toContain("bad");
    expect(changes.log).toContain("+good");
    expect(changes.log).toContain("    clean message");
    const env = agentGitEnvironment(worktree);
    expect(git(["status", "--porcelain"], env).out).toBe("");
    // Nothing was pushed yet: the replacement starts where the task started.
    const { worktrees: fresh, home: freshHome } = setup();
    const other = await prepared(fresh, "task-2");
    writeFileSync(join(other.path, "c.txt"), "c\n");
    const one = unwrap(await fresh.commit("task-2", reader(freshHome), "one", author));
    writeFileSync(join(other.path, "c.txt"), "c2\n");
    const again = unwrap(await fresh.commit("task-2", reader(freshHome), "again", author, true));
    expect(again.parent).toBe(one.parent);
  });

  it("lists non-ASCII paths as they are, so a term in a file name is found (F-0001)", async () => {
    const { worktrees, home } = setup();
    const worktree = await prepared(worktrees, "task-1");
    // A plain name, and one git still quotes (it has a double quote) even without quotePath.
    // The term is in the names; it is in the contents too, so the found lines show how each
    // file name was read from the log.
    writeFileSync(join(worktree.path, "メモ-ターム.txt"), "ターム\n");
    writeFileSync(join(worktree.path, 'q"ターム.txt'), "ターム\n");
    const made = unwrap(await worktrees.commit("task-1", reader(home), "add notes", author));
    const changes = unwrap(await worktrees.changesToPush("task-1"));
    expect(changes.log).toContain("+++ b/メモ-ターム.txt\n");
    expect(changes.log).not.toMatch(/\\3\d\d/);
    const findings = findInPushedLog(changes.log, { terms: ["ターム"], secrets: [] });
    const short = made.commit.slice(0, 12);
    expect(findings).toHaveLength(3);
    expect(findings).toEqual(
      expect.arrayContaining([
        { what: "business-term", where: `commit ${short} path` },
        { what: "business-term", where: `commit ${short} メモ-ターム.txt:1` },
        { what: "business-term", where: `commit ${short} q\\"ターム.txt:1` },
      ]),
    );
  });

  it("drops the unpushed commits when the replacement has no change left (F-0004)", async () => {
    const { worktrees, home } = setup();
    const worktree = await prepared(worktrees, "task-1");
    const start = git(["rev-parse", "HEAD"], agentGitEnvironment(worktree)).out.trim();
    writeFileSync(join(worktree.path, "refused.txt"), "refused\n");
    unwrap(await worktrees.commit("task-1", reader(home), "refused", author));
    rmSync(join(worktree.path, "refused.txt"));
    expect(unwrap(await worktrees.commit("task-1", reader(home), "m", author, true))).toEqual({
      commit: start,
      parent: start,
    });
    const env = agentGitEnvironment(worktree);
    expect(git(["rev-parse", "HEAD"], env).out.trim()).toBe(start);
    expect(git(["status", "--porcelain"], env).out).toBe("");
    expect(await worktrees.changesToPush("task-1")).toEqual({
      ok: false,
      error: { kind: "nothing-to-push" },
    });
    // The server leaves the scratch git dirs to the pool's wipe of the home (F-0006): it never
    // deletes recursively inside a directory the run's user can change.
    expect(readdirSync(home).filter((name) => name.startsWith(".aiorg-commit-"))).toHaveLength(2);
  });

  it("refuses to push a commit that is no longer the worktree's HEAD (F-0004)", async () => {
    const { upstream, worktrees, home } = setup();
    const worktree = await prepared(worktrees, "task-1");
    writeFileSync(join(worktree.path, "a.txt"), "a\n");
    unwrap(await worktrees.commit("task-1", reader(home), "a", author));
    const listed = unwrap(await worktrees.changesToPush("task-1"));
    writeFileSync(join(worktree.path, "a.txt"), "b\n");
    unwrap(await worktrees.commit("task-1", reader(home), "b", author, true));
    expect(await worktrees.push("task-1", listed.head, undefined)).toMatchObject({
      ok: false,
      error: { kind: "git-failed" },
    });
    expect(git(["-C", upstream, "rev-parse", "--verify", "-q", "aiorg/task-1"]).code).not.toBe(0);
    expect(await worktrees.pushedCommit("task-1")).toBeUndefined();
  });

  it("does not overwrite a task branch that moved elsewhere on the remote", async () => {
    const { upstream, worktrees, home } = setup();
    const worktree = await prepared(worktrees, "task-1");
    writeFileSync(join(worktree.path, "README.md"), "mine\n");
    const mine = unwrap(await worktrees.commit("task-1", reader(home), "mine", author));
    expect(git(["-C", upstream, "checkout", "-q", "-b", "aiorg/task-1"]).code).toBe(0);
    writeFileSync(join(upstream, "README.md"), "theirs\n");
    commit(upstream, "theirs");
    expect(git(["-C", upstream, "checkout", "-q", "main"]).code).toBe(0);
    const result = await worktrees.push("task-1", mine.commit, undefined);
    expect(result).toMatchObject({ ok: false, error: { kind: "git-failed" } });
    expect(await worktrees.pushedCommit("task-1")).toBeUndefined();
  });

  it("reads the selected files with the lines changed since the last push (DR-0022 B)", async () => {
    const { worktrees, home } = setup();
    const worktree = await prepared(worktrees, "task-1");
    mkdirSync(join(worktree.path, "ci"));
    writeFileSync(join(worktree.path, "ci", "a.yml"), "1\n2\n3\n4\n5\n");
    writeFileSync(join(worktree.path, "ci", "link.yml"), "x\n");
    const first = unwrap(await worktrees.commit("task-1", reader(home), "add", author));
    const selectCi = (path: string) => path.startsWith("ci/");
    const added = unwrap(await worktrees.changesToPush("task-1", selectCi));
    expect(added.files).toEqual([
      { kind: "file", path: "ci/a.yml", content: "1\n2\n3\n4\n5\n", changed: { kind: "new-file" } },
      { kind: "file", path: "ci/link.yml", content: "x\n", changed: { kind: "new-file" } },
    ]);
    unwrap(await worktrees.push("task-1", first.commit, undefined));
    // Line 2 changed and line 4 removed; a file that becomes a symlink is not a file.
    writeFileSync(join(worktree.path, "ci", "a.yml"), "1\ntwo\n3\n5\n");
    rmSync(join(worktree.path, "ci", "link.yml"));
    symlinkSync("a.yml", join(worktree.path, "ci", "link.yml"));
    unwrap(await worktrees.commit("task-1", reader(home), "change", author));
    const changed = unwrap(await worktrees.changesToPush("task-1", selectCi));
    expect(changed.base).toBe(first.commit);
    expect(changed.files).toEqual([
      {
        kind: "file",
        path: "ci/a.yml",
        content: "1\ntwo\n3\n5\n",
        changed: { kind: "lines", lines: [1, 2, 3, 4] },
      },
      { kind: "not-a-file", path: "ci/link.yml" },
    ]);
  });
});

describe("a task's pull request that conflicts with its base branch (ADR 0008)", () => {
  const author = { name: "aiorg[bot]", email: "1+aiorg[bot]@users.noreply.github.com" };
  const reader = (home: string) => ({ uid: 61001, gid: 61001, home });
  const unwrap = <T>(result: { ok: true; value: T } | { ok: false; error: unknown }): T => {
    if (!result.ok) throw new Error(JSON.stringify(result.error));
    return result.value;
  };
  /** A task that pushed a change to the README, and a change to the same line on main since. */
  const diverged = async () => {
    const s = setup();
    const worktree = await prepared(s.worktrees, "task-1");
    writeFileSync(join(worktree.path, "README.md"), "hello from the task\n");
    const mine = unwrap(await s.worktrees.commit("task-1", reader(s.home), "mine", author));
    unwrap(await s.worktrees.push("task-1", mine.commit, undefined));
    writeFileSync(join(s.upstream, "README.md"), "hello from main\n");
    writeFileSync(join(s.upstream, "main.txt"), "only on main\n");
    commit(s.upstream, "main moved on");
    const main = git(["-C", s.upstream, "rev-parse", "main"]).out.trim();
    return { ...s, worktree, mine, main };
  };
  const parentsOf = (upstreamOrClone: string, commitId: string) =>
    git(["--git-dir", upstreamOrClone, "rev-list", "--parents", "-n", "1", commitId])
      .out.trim()
      .split(" ")
      .slice(1);

  it("merges the latest branch into the worktree, leaving conflict markers committed for the executor", async () => {
    const { worktrees, worktree, home, mine, main, repository } = await diverged();
    const updated = unwrap(await worktrees.updateBranch("task-1", reader(home), author));
    expect(updated).toMatchObject({ kind: "merged", base: main, conflicts: ["README.md"] });
    if (updated.kind !== "merged") return;
    expect(parentsOf(repository.cloneDir, updated.commit)).toEqual([mine.commit, main]);
    const readme = readFileSync(join(worktree.path, "README.md"), "utf8");
    expect(readme).toContain("<<<<<<< ");
    expect(readme).toContain("hello from the task\n=======\nhello from main\n>>>>>>> ");
    expect(readFileSync(join(worktree.path, "main.txt"), "utf8")).toBe("only on main\n");
    const env = agentGitEnvironment(worktree);
    expect(git(["rev-parse", "HEAD"], env).out.trim()).toBe(updated.commit);
    expect(git(["status", "--porcelain"], env).out).toBe("");
    // Already merged: nothing changes.
    expect(unwrap(await worktrees.updateBranch("task-1", reader(home), author))).toEqual({
      kind: "up-to-date",
      base: main,
    });
  });

  it("checks only the resolution and the task's own commits when pushing the merge", async () => {
    const { worktrees, worktree, home, upstream, main } = await diverged();
    const merged = unwrap(await worktrees.updateBranch("task-1", reader(home), author));
    writeFileSync(join(worktree.path, "README.md"), "hello from both\n");
    const resolved = unwrap(await worktrees.commit("task-1", reader(home), "resolve", author));
    const changes = unwrap(await worktrees.changesToPush("task-1"));
    // main's own commit is public already, so it is not listed; the merge and the fix are.
    expect(changes.log).not.toContain(`commit ${main}`);
    expect(changes.log).not.toContain("only on main");
    if (merged.kind !== "merged") throw new Error("expected a merge");
    expect(changes.log).toContain(`commit ${merged.commit}`);
    expect(changes.log).toContain("+hello from both");
    unwrap(await worktrees.push("task-1", changes.head, undefined));
    const branch = git(["-C", upstream, "rev-parse", "aiorg/task-1"]).out.trim();
    expect(branch).toBe(resolved.commit);
    expect(git(["-C", upstream, "merge-base", "--is-ancestor", main, branch]).code).toBe(0);
  });

  it("keeps the merge when the unpushed commits are replaced, and scans what the replacement resolved", async () => {
    const { worktrees, worktree, home, repository, mine, main } = await diverged();
    unwrap(await worktrees.updateBranch("task-1", reader(home), author));
    writeFileSync(join(worktree.path, "README.md"), "a resolution with Zorblax\n");
    unwrap(await worktrees.commit("task-1", reader(home), "resolve", author));
    writeFileSync(join(worktree.path, "README.md"), "a clean resolution\n");
    const replaced = unwrap(await worktrees.commit("task-1", reader(home), "clean", author, true));
    expect(parentsOf(repository.cloneDir, replaced.commit)).toEqual([mine.commit, main]);
    const changes = unwrap(await worktrees.changesToPush("task-1"));
    expect(changes.log).not.toContain("Zorblax");
    // A merge commit's own content is shown (git log shows no patch for a merge by default).
    expect(changes.log).toContain("+a clean resolution");
    expect(findInPushedLog(changes.log, { terms: ["clean resolution"], secrets: [] })).not.toEqual(
      [],
    );
  });

  it("refuses to merge while the worktree has changes not committed", async () => {
    const { worktrees, worktree, home } = await diverged();
    writeFileSync(join(worktree.path, "draft.txt"), "not committed\n");
    expect(await worktrees.updateBranch("task-1", reader(home), author)).toEqual({
      ok: false,
      error: { kind: "uncommitted-changes" },
    });
    expect(readFileSync(join(worktree.path, "README.md"), "utf8")).toBe("hello from the task\n");
  });

  it("leaves the main branch's workflow changes out of the files a push reads, but not out of what it updates", async () => {
    const s = setup();
    const worktree = await prepared(s.worktrees, "task-1");
    writeFileSync(join(worktree.path, "mine.txt"), "mine\n");
    const mine = unwrap(await s.worktrees.commit("task-1", reader(s.home), "mine", author));
    unwrap(await s.worktrees.push("task-1", mine.commit, undefined));
    mkdirSync(join(s.upstream, "ci"));
    writeFileSync(join(s.upstream, "ci", "main.yml"), "on main\n");
    commit(s.upstream, "a workflow on main");
    const merged = unwrap(await s.worktrees.updateBranch("task-1", reader(s.home), author));
    expect(merged).toMatchObject({ kind: "merged", conflicts: [] });
    const changes = unwrap(
      await s.worktrees.changesToPush("task-1", (path) => path.startsWith("ci/")),
    );
    expect(changes.files).toEqual([]);
    // GitHub sees the branch's update bring the workflow: the push needs the permission.
    expect(changes.updatedPaths).toEqual(["ci/main.yml"]);
  });
});

describe("a resumed task whose worktree was removed (ADR 0008 migration)", () => {
  const author = { name: "aiorg[bot]", email: "1+aiorg[bot]@users.noreply.github.com" };
  const reader = (home: string) => ({ uid: 61001, gid: 61001, home });

  it("creates it again from the task's branch as pushed, and pushes on top of it", async () => {
    const { worktrees, home, upstream } = setup();
    const worktree = await prepared(worktrees, "task-1");
    writeFileSync(join(worktree.path, "README.md"), "pushed by the task\n");
    const made = await worktrees.commit("task-1", reader(home), "mine", author);
    if (!made.ok) throw new Error("commit failed");
    expect((await worktrees.push("task-1", made.value.commit, undefined)).ok).toBe(true);
    // Someone else pushed on the pull request's branch meanwhile.
    expect(git(["-C", upstream, "checkout", "-q", "aiorg/task-1"]).code).toBe(0);
    writeFileSync(join(upstream, "other.txt"), "from a reviewer\n");
    commit(upstream, "reviewer");
    const remote = git(["-C", upstream, "rev-parse", "HEAD"]).out.trim();
    expect(git(["-C", upstream, "checkout", "-q", "main"]).code).toBe(0);
    await worktrees.removeExcept(new Set());

    const again = await worktrees.prepare("task-1", "task-branch");
    if (!again.ok) throw new Error(again.error.reason);
    expect(readFileSync(join(again.value.path, "README.md"), "utf8")).toBe("pushed by the task\n");
    expect(readFileSync(join(again.value.path, "other.txt"), "utf8")).toBe("from a reviewer\n");
    expect(await worktrees.pushedCommit("task-1")).toBe(remote);
    writeFileSync(join(again.value.path, "README.md"), "fixed again\n");
    const next = await worktrees.commit("task-1", reader(home), "fix", author);
    if (!next.ok) throw new Error("commit failed");
    expect(next.value.parent).toBe(remote);
    expect((await worktrees.push("task-1", next.value.commit, undefined)).ok).toBe(true);
  });

  it("refuses to create a worktree for a pull request whose branch is gone", async () => {
    const { worktrees } = setup();
    const prepared = await worktrees.prepare("task-9", "task-branch");
    expect(prepared.ok).toBe(false);
    if (prepared.ok) return;
    expect(prepared.error.kind).toBe("worktree-unavailable");
    expect(prepared.error.reason).toContain("aiorg/task-9");
  });

  it("starts a resumed task that never pushed from the latest branch", async () => {
    const { worktrees, upstream } = setup();
    writeFileSync(join(upstream, "README.md"), "latest\n");
    commit(upstream, "latest");
    const fresh = await worktrees.prepare("task-2", "task-branch-if-pushed");
    if (!fresh.ok) throw new Error(fresh.error.reason);
    expect(readFileSync(join(fresh.value.path, "README.md"), "utf8")).toBe("latest\n");
  });
});

describe("changedLinesInPatch", () => {
  const patch = (...hunks: string[]) =>
    ["diff --git a/f b/f", "index 1..2 100644", "--- a/f", "+++ b/f", ...hunks, ""].join("\n");

  it("marks added lines, and the line before lines replaced", () => {
    expect(changedLinesInPatch(patch("@@ -0,0 +1,2 @@", "+a", "+b"))).toEqual([1, 2]);
    expect(changedLinesInPatch(patch("@@ -5 +5 @@", "-old", "+new"))).toEqual([4, 5]);
    expect(changedLinesInPatch(patch("@@ -5,3 +5 @@", "-a", "-b", "-c", "+d"))).toEqual([4, 5]);
  });

  it("marks the lines on both sides of a removal with nothing in its place", () => {
    expect(changedLinesInPatch(patch("@@ -4 +3,0 @@", "-gone"))).toEqual([3, 4]);
    expect(changedLinesInPatch(patch("@@ -1 +0,0 @@", "-first"))).toEqual([1]);
  });

  it("reads every hunk, context lines between blocks included, and ignores the no-newline note", () => {
    expect(
      changedLinesInPatch(
        patch(
          "@@ -2 +2 @@",
          "-x",
          "+y",
          "@@ -8,3 +8,3 @@",
          "+n",
          " same",
          "-z",
          "\\ No newline at end of file",
        ),
      ),
    ).toEqual([1, 2, 8, 9, 10]);
  });

  it("marks nothing in a patch without hunks (a mode change)", () => {
    expect(changedLinesInPatch("diff --git a/f b/f\nold mode 100644\nnew mode 100755\n")).toEqual(
      [],
    );
  });
});
