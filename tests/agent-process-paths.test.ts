import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { expect, it } from "vitest";
import { loadAgentPolicy, mayStartProcesses, repoRoot } from "./agent-policy.js";

// Part of the box isolation check (with tests/integration/agent-isolation.test.ts; whether it is
// protected: docs/remote-acceptance.md "保護する基準ファイル"; the list is .github/CODEOWNERS).
// An agent is a process the server starts,
// and the integration check proves the agents started in its scenario are confined. This check
// catches a new place in the server's code that starts a process (or runs code in another
// thread): such a place must be in processStarters of the agent policy (tests/agent-policy.yaml,
// with the reason each one is safe), a change of that file.
//
// Limits: it reads the TypeScript and JavaScript under src/ only, as text. It stops an accidental
// new path, not a deliberate one: a module name built at run time, createRequire, or
// process["execve"] slip past it, and so do the shell entry points the box runs (bin/, the
// image's entrypoint), which are outside src/.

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

it("starts processes only from the files the agent policy allows", () => {
  const policy = loadAgentPolicy();
  const found = sourceFiles(join(repoRoot, "src"))
    .filter((path) => STARTS_PROCESS.test(readFileSync(path, "utf8")))
    .map((path) => relative(repoRoot, path));
  expect(found.length, "the scan finds the launcher, so it is not vacuous").toBeGreaterThan(0);
  expect(found.filter((path) => !mayStartProcesses(policy, path))).toEqual([]);
});
