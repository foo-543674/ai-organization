import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { expect, it } from "vitest";

// Part of the box isolation check (with tests/integration/agent-isolation.test.ts; whether it is
// protected: docs/remote-acceptance.md "保護する基準ファイル"; the list is .github/CODEOWNERS).
// An agent is a process the server starts,
// and the integration check proves the agents started in its scenario are confined. This check
// catches a new place in the server's code that starts a process (or runs code in another
// thread): such a place must be added to the list below, a change of this file.
//
// Limits: it reads the TypeScript and JavaScript under src/ only, as text. It stops an accidental
// new path, not a deliberate one: a module name built at run time, createRequire, or
// process["execve"] slip past it, and so do the shell entry points the box runs (bin/, the
// image's entrypoint), which are outside src/.

const repoRoot = resolve(import.meta.dirname, "..");

/** Files allowed to start processes, and why each one is safe. */
const ALLOWED: Readonly<Record<string, string>> = {
  "src/infrastructure/agents/command-agent-launcher.ts":
    "the launcher: starts agents (proved confined by tests/integration/agent-isolation.test.ts)",
  "src/infrastructure/agents/agent-user-pool.ts":
    "stops a reused agent user's leftovers with kill, run as that agent user",
  "src/infrastructure/agents/check-agent-isolation.ts":
    "the startup probe: sleep, id, cat, ls, kill as agent users, with a fixed environment",
  "src/infrastructure/peer-credentials/read-peer-credentials.ts":
    "perl reading SO_PEERCRED of the agent socket; gets the socket, runs no agent input",
  "src/infrastructure/code/task-worktrees.ts":
    "the server's own git (clone, fetch, worktree add and prune) as root: argv without a shell, " +
    "an environment holding none of the server's variables, no hooks, fsmonitor or credential " +
    "helper, the server-owned clone as its repository (never a worktree's .git), and no agent " +
    "input but a validated task id (URL and branch come from the config). It starts no " +
    "agent. It also builds the git environment the launcher gives executors; that the " +
    "executor's git status and git diff run nothing the agent planted is checked by " +
    "tests/integration/agent-isolation.test.ts",
};

/** Ways for Node code to start a process or run code outside the main thread. */
const STARTS_PROCESS =
  /child_process|worker_threads|["'`](?:node:)?cluster["'`]|process\s*\.\s*(?:binding|_linkedBinding|dlopen|execve)\b/;

const sourceFiles = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return /\.[cm]?[jt]sx?$/.test(entry.name) && !/\.test\.[cm]?[jt]sx?$/.test(entry.name)
      ? [path]
      : [];
  });

it("starts processes only from the files the isolation check allows", () => {
  const found = sourceFiles(join(repoRoot, "src"))
    .filter((path) => STARTS_PROCESS.test(readFileSync(path, "utf8")))
    .map((path) => relative(repoRoot, path));
  expect(found.length, "the scan finds the launcher, so it is not vacuous").toBeGreaterThan(0);
  expect(found.filter((path) => !(path in ALLOWED))).toEqual([]);
});
