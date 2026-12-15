import { describe, expect, it } from "vitest";
import { EXIT_OK, EXIT_REFUSED, EXIT_USAGE, runCli, type CliDeps } from "./run-cli.js";

interface Sent {
  readonly url: string;
  readonly body: unknown;
}

const claimedTask = {
  id: "t-1",
  request: "調べて",
  state: "claimed",
  claimedBy: "executor-1",
  createdAt: "2026-12-14T00:00:00.000Z",
  claimedAt: "2026-12-14T00:01:00.000Z",
};

const harness = (answer: () => Response | Promise<Response>, argv: string[], env = {}) => {
  const sent: Sent[] = [];
  const out: string[] = [];
  const err: string[] = [];
  const deps: CliDeps = {
    argv,
    env: {
      AIORG_API_URL: "http://127.0.0.1:8787",
      AIORG_TASK_ID: "t-1",
      AIORG_AGENT_ID: "executor-1",
      ...env,
    },
    fetch: async (input, init) => {
      const url = input instanceof URL ? input.href : typeof input === "string" ? input : input.url;
      const body: unknown = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      sent.push({ url, body });
      return answer();
    },
    readTextFile: (path) => Promise.resolve(`contents of ${path}`),
    out: (line) => out.push(line),
    err: (line) => err.push(line),
  };
  return { deps, sent, out, err };
};

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });

describe("aiorg CLI", () => {
  it("adds context from a file without a task id", async () => {
    const addition = {
      id: "c",
      escalationId: "q:1",
      taskId: "t",
      layer: "one-off",
      owner: "task",
      placement: "kept-with-task",
      text: "contents of note",
      addedBy: "executor-1",
      addedAt: claimedTask.createdAt,
    };
    const h = harness(
      () => json(201, addition),
      ["context", "add", "--layer", "one-off", "--text-file", "note"],
      { AIORG_TASK_ID: undefined, AIORG_ESCALATION_ID: "q:1" },
    );
    expect(await runCli(h.deps)).toBe(EXIT_OK);
    expect(h.sent).toEqual([
      {
        url: "http://127.0.0.1:8787/api/escalations/q%3A1/context",
        body: { agentId: "executor-1", layer: "one-off", text: addition.text },
      },
    ]);
    expect(h.out).toEqual(["c"]);
  });

  it("uses an explicit escalation instead of the environment for inline text", async () => {
    const h = harness(
      () => json(409, { error: { code: "decision-not-recorded", message: "open" } }),
      ["context", "add", "--layer", "purpose-context", "--text", "rule", "--escalation", "q"],
      { AIORG_ESCALATION_ID: "other" },
    );
    expect(await runCli(h.deps)).toBe(EXIT_REFUSED);
    expect(h.sent).toEqual([
      {
        url: "http://127.0.0.1:8787/api/escalations/q/context",
        body: { agentId: "executor-1", layer: "purpose-context", text: "rule" },
      },
    ]);
    expect(h.err).toEqual(["aiorg: refused (decision-not-recorded): open"]);
  });

  it("requires exactly one source for the curator text", async () => {
    for (const args of [[], ["--text", "x", "--text-file", "file"]]) {
      const argv = ["context", "add", "--layer", "one-off", "--escalation", "q", ...args];
      const h = harness(() => json(500, {}), argv);
      expect(await runCli(h.deps)).toBe(EXIT_USAGE);
      expect(h.sent).toEqual([]);
    }
  });

  it("sends a question and prints the escalation id", async () => {
    const h = harness(() => json(201, { escalationId: "q" }), ["escalate", "--question", "why?"]);
    expect(await runCli(h.deps)).toBe(EXIT_OK);
    expect(h.sent).toEqual([
      {
        url: "http://127.0.0.1:8787/api/tasks/t-1/escalations",
        body: { agentId: "executor-1", question: "why?" },
      },
    ]);
    expect(h.out).toEqual(["q"]);
  });

  it("claims the task named by the environment as the agent named by the environment", async () => {
    const h = harness(() => json(200, claimedTask), ["claim"]);
    expect(await runCli(h.deps)).toBe(EXIT_OK);
    expect(h.sent).toEqual([
      { url: "http://127.0.0.1:8787/api/tasks/t-1/claim", body: { agentId: "executor-1" } },
    ]);
    expect(h.out).toEqual(["t-1 claimed by executor-1"]);
  });

  it("reports an artifact given on the command line, with options overriding the environment", async () => {
    const h = harness(
      () =>
        json(200, {
          ...claimedTask,
          state: "completed",
          completedAt: claimedTask.claimedAt,
          artifact: "done",
        }),
      ["report", "--task", "t-9", "--artifact", "done"],
    );
    expect(await runCli(h.deps)).toBe(EXIT_OK);
    expect(h.sent).toEqual([
      {
        url: "http://127.0.0.1:8787/api/tasks/t-9/report",
        body: { agentId: "executor-1", artifact: "done" },
      },
    ]);
  });

  it("accepts --name=value options", async () => {
    const h = harness(() => json(200, claimedTask), ["claim", "--task=t-7", "--agent=executor-2"]);
    expect(await runCli(h.deps)).toBe(EXIT_OK);
    expect(h.sent).toEqual([
      { url: "http://127.0.0.1:8787/api/tasks/t-7/claim", body: { agentId: "executor-2" } },
    ]);
  });

  it("reads the artifact from a file", async () => {
    const h = harness(
      () =>
        json(200, {
          ...claimedTask,
          state: "completed",
          completedAt: claimedTask.claimedAt,
          artifact: "x",
        }),
      ["report", "--artifact-file", "out.md"],
    );
    expect(await runCli(h.deps)).toBe(EXIT_OK);
    expect(h.sent[0]?.body).toEqual({ agentId: "executor-1", artifact: "contents of out.md" });
  });

  it("exits 1 with the server's message when the claim is refused", async () => {
    const h = harness(
      () => json(409, { error: { code: "already-claimed", message: "taken" } }),
      ["claim"],
    );
    expect(await runCli(h.deps)).toBe(EXIT_REFUSED);
    expect(h.err).toEqual(["aiorg: refused (already-claimed): taken"]);
  });

  it("exits 1 when the server cannot be reached", async () => {
    const h = harness(() => Promise.reject(new TypeError("fetch failed")), ["claim"]);
    expect(await runCli(h.deps)).toBe(EXIT_REFUSED);
  });

  it("exits 2 without calling the server for usage errors", async () => {
    const cases: [string[], Record<string, string>][] = [
      [[], {}],
      [["escalate"], {}],
      [["finish"], {}],
      [["report"], {}],
      [["report", "--artifact", "a", "--artifact-file", "b"], {}],
      [["claim"], { AIORG_TASK_ID: "" }],
      [["claim"], { AIORG_API_URL: "" }],
      [["claim", "--unknown"], {}],
      [["claim", "--task"], {}],
      [["claim", "--task", "a", "--task", "b"], {}],
    ];
    for (const [argv, env] of cases) {
      const h = harness(() => json(200, claimedTask), argv, env);
      expect(await runCli(h.deps)).toBe(EXIT_USAGE);
      expect(h.sent).toEqual([]);
    }
  });
});
