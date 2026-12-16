import { expect, it } from "vitest";
import { submitRequestResponse } from "../../src/contract/work-board.js";
import {
  agentSuite,
  baseUrl,
  fetchBoard,
  github,
  ownerFetch,
  run,
  upstreamDir,
  waitFor,
} from "./agent-loop.js";
import { FAKE_REPOSITORY, FAKE_TOKEN } from "./fake-github.js";

// The executor publishes its task's changes through the server (ADR 0007): the server commits as
// the run's user, checks the content, pushes the task's branch, opens the pull request and reads
// CI. The upstream is a local repository and GitHub is a fake (fake-github.ts); the test executor
// (agents/executor.sh, publish-probe) stands in for a real agent.

const git = (...args: string[]) =>
  run("git", ["--git-dir", `${upstreamDir}/.git`, ...args], {
    PATH: process.env["PATH"],
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
  });

agentSuite("publishing a task's code", () => {
  it("pushes the task's branch, opens its pull request and fixes a failed check", async () => {
    const response = await ownerFetch(`${baseUrl}/api/requests`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "publish-probe: README に 1 行足して" }),
    });
    expect(response.status).toBe(201);
    const { taskId } = submitRequestResponse.parse(await response.json());
    const task = await waitFor(async () => {
      const found = (await fetchBoard()).find((item) => item.id === taskId);
      return found?.state === "completed" || found?.state === "abandoned" ? found : undefined;
    }, 90_000);
    expect(task.state).toBe("completed");
    const artifact = task.state === "completed" ? task.artifact : "";

    // The push with the business term was refused, naming the place but not the term.
    expect(artifact).toContain("aiorg: refused (content-refused)");
    expect(artifact).toContain("a business term in commit");
    expect(artifact).not.toContain("push-was-not-refused");
    expect(artifact.toLowerCase()).not.toContain("zorblax");
    // CI failed with its log quoted, then passed after the fix; the second pr call found the
    // pull request already open.
    expect(artifact).toMatch(/checks of [0-9a-f]{40}: failure/);
    expect(artifact).toContain("  | error: README.md contains BROKEN");
    expect(artifact).toMatch(/checks of [0-9a-f]{40}: success/);
    expect(artifact).toContain(`opened ${github?.url ?? ""}/pull/1`);
    expect(artifact).toContain(`already open ${github?.url ?? ""}/pull/1`);
    // The agent never had the token.
    expect(artifact).not.toContain("token-in-environment");
    expect(artifact).not.toContain(FAKE_TOKEN);

    // The branch holds only clean commits by the configured author, the fix on top.
    const branch = `aiorg/${taskId}`;
    const log = await git("log", "-p", "--format=%an <%ae>%n%B", `main..${branch}`);
    expect(log.code).toBe(0);
    expect(log.output.toLowerCase()).not.toContain("zorblax");
    expect(log.output).toContain("aiorg test <aiorg-test@example.invalid>");
    expect((await git("show", `${branch}:README.md`)).output).toBe("# fixture\nfixed\n");
    expect((await git("rev-list", "--count", `main..${branch}`)).output.trim()).toBe("2");

    // GitHub saw the App's token on every repository call and one pull request for the branch.
    const requests = github?.requests ?? [];
    const created = requests.filter((r) => r.method === "POST" && r.path.endsWith("/pulls"));
    expect(created).toHaveLength(1);
    expect(created[0]?.body).toMatchObject({
      head: branch,
      base: "main",
      title: "Add a line to the README",
      body: "Adds a line.",
    });
    const repoCalls = requests.filter((r) => r.path.startsWith(`/repos/${FAKE_REPOSITORY}/`));
    for (const call of repoCalls.filter((r) => !r.path.endsWith("/installation"))) {
      expect(call.authorization).toBe(`Bearer ${FAKE_TOKEN}`);
    }
    const issued = requests.filter((r) => r.path.endsWith("/access_tokens"));
    expect(issued.length).toBeGreaterThan(0);
    expect(issued[0]?.body).toMatchObject({ repositories: ["fixture"] });
  }, 120_000);
});
