import { existsSync, statSync } from "node:fs";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { submitRequestResponse } from "../../src/contract/work-board.js";
import {
  agentSuite,
  baseUrl,
  fetchBoard,
  ownerFetch,
  rendezvous,
  run,
  waitFor,
  waitForFinish,
  worktreesDir,
} from "./agent-loop.js";

// The executor edits a per-task worktree of the Organization's code repository and reports the
// diff (ADR 0006). The test executor (agents/executor.sh) stands in for a real agent.

const submit = async (text: string) => {
  const response = await ownerFetch(`${baseUrl}/api/requests`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text }),
  });
  expect(response.status).toBe(201);
  return submitRequestResponse.parse(await response.json()).taskId;
};

const pending = new Set<string>();
const release = async (agentId: string) => {
  await writeFile(join(rendezvous, `release-${agentId}`), "");
  await waitForFinish(agentId);
  pending.delete(agentId);
};

/** A live identity-probe run: it waits until released, so the test can act as its user. */
const live = async () => {
  const taskId = await submit("identity-probe");
  const [uid, , task, agentId] = await waitFor(async () => {
    const fields = (await readFile(join(rendezvous, taskId), "utf8")).trim().split(" ");
    return fields.length === 4 ? fields : undefined;
  }, 30_000);
  expect(task).toBe(taskId);
  if (agentId === undefined) throw new Error("no agent id");
  pending.add(agentId);
  return { uid: Number(uid), taskId, agentId, worktree: join(worktreesDir, taskId) };
};

const shAs = (uid: number, script: string, ...args: string[]) =>
  run("sh", ["-c", script, "sh", ...args], { PATH: "/usr/bin:/bin" }, uid);

agentSuite("task worktrees", () => {
  afterEach(async () => {
    await Promise.all([...pending].map(release));
  }, 45_000);

  it("reports the diff of the files the executor changed in its task's worktree", async () => {
    const taskId = await submit("edit-probe: README を直して");
    const task = await waitFor(async () => {
      const found = (await fetchBoard()).find((item) => item.id === taskId);
      return found?.state === "completed" || found?.state === "abandoned" ? found : undefined;
    }, 30_000);
    expect(task.state).toBe("completed");
    const artifact = task.state === "completed" ? task.artifact : "";
    expect(artifact).toContain("diff --git a/README.md b/README.md");
    expect(artifact).toContain(`+edited by ${taskId}`);
    // The report completes the task while the run is still going; the launcher takes the
    // worktree back only after the run ends, before the server logs how it ended.
    if (task.state === "completed") await waitForFinish(task.claimedBy);

    const worktree = join(worktreesDir, taskId);
    expect(await readFile(join(worktree, "README.md"), "utf8")).toBe(
      `# fixture\nedited by ${taskId}\n`,
    );
    // Between runs no agent reaches the worktree.
    const top = statSync(worktree);
    expect(top.uid).toBe(0);
    expect(top.mode & 0o777).toBe(0o700);
    // Git used neither the agent's global config nor the git dir it planted.
    expect((await readdir(rendezvous)).filter((name) => name.startsWith("trap-"))).toEqual([]);
  }, 60_000);

  it("keeps another task's executor out of the worktree while it is lent", async () => {
    const a = await live();
    const b = await live();
    expect(b.uid).not.toBe(a.uid);
    expect(existsSync(a.worktree)).toBe(true);

    const write = 'printf "x\\n" >>"$1/README.md"';
    expect((await shAs(b.uid, write, a.worktree)).code).not.toBe(0);
    expect((await shAs(b.uid, 'ls "$1"', a.worktree)).code).not.toBe(0);
    expect((await shAs(b.uid, 'cat "$1/README.md"', a.worktree)).code).not.toBe(0);
    // The run the worktree is lent to can write it.
    expect((await shAs(a.uid, write, a.worktree)).code).toBe(0);
    expect((await shAs(b.uid, write, b.worktree)).code).toBe(0);
  }, 90_000);
});
