import { spawnSync } from "node:child_process";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import type { AgentAssignment } from "../../src/application/agent-launcher.js";
import type { DecisionJudgment } from "../../src/domain/decision-judgment.js";
import type { DecisionReason } from "../../src/domain/decision-reason.js";
import type { EscalationQuestion } from "../../src/domain/escalation-question.js";
import type { AgentId, EscalationId, OrganizationId, TaskId } from "../../src/domain/ids.js";
import type { EventId } from "../../src/domain/organization-event.js";
import type { RequestText } from "../../src/domain/request-text.js";
import {
  ARTIFACT_FILE_NAME,
  describeAssignment,
} from "../../src/infrastructure/agents/describe-assignment.js";
import { EXIT_USAGE, readFileInHome, runCli } from "../../src/interfaces/cli/run-cli.js";

// Runs every aiorg example of the assignments through a real shell, as an agent copying the
// example would, and hands the resulting argv to the real aiorg parser with ids only from the
// environment (ADR 0005: a resumed executor added a --task-id that does not exist). The result
// file the executor is told to write is a real file in a stand-in home, read by the real reader.

const taskId = "task" as TaskId;
const escalationId = "question" as EscalationId;
const base = { agentId: "agent" as AgentId, taskRequest: "request" as RequestText };
const event = {
  recordedBy: { kind: "owner" },
  id: "event" as EventId,
  organizationId: "org" as OrganizationId,
  occurredAt: new Date(0),
  taskId,
} as const;
const escalation = {
  id: escalationId,
  organizationId: event.organizationId,
  taskId,
  raisedAt: event.occurredAt,
  raisedBy: base.agentId,
  question: "which?" as EscalationQuestion,
};
const answered = {
  ...escalation,
  state: "answered",
  decision: {
    judgment: "A" as DecisionJudgment,
    reason: "fast" as DecisionReason,
    decidedAt: event.occurredAt,
  },
} as const;
const assignments: readonly AgentAssignment[] = [
  {
    ...base,
    role: "executor",
    kind: "unclaimed-task-exists",
    event: { ...event, kind: "unclaimed-task-exists" },
  },
  {
    ...base,
    role: "executor",
    kind: "task-resumed",
    event: { ...event, kind: "decision-recorded", escalationId },
    decisions: [answered],
  },
  {
    ...base,
    role: "context-curator",
    kind: "decision-recorded",
    event: { ...event, kind: "decision-recorded", escalationId },
    escalation: answered,
  },
];

// A result with the shapes the owner observed being denied as quoted arguments (ADR 0005).
const result = "title\n\n## 1. heading\nbody\n# heading\n\n| a | b |\n|---|---|\n| 1 | 2 |\n";
const places = { organization: "/o", owner: "/w" };

let binDir = "";
let home = "";
beforeAll(async () => {
  binDir = await mkdtemp(join(tmpdir(), "aiorg-examples-"));
  const stub = join(binDir, "aiorg");
  // Prints the argv the shell passed, NUL-separated, instead of calling the server.
  await writeFile(stub, "#!/bin/sh\nprintf '%s\\0' \"$@\"\n");
  await chmod(stub, 0o755);
  home = await mkdtemp(join(tmpdir(), "aiorg-home-"));
  // What the executor's Write tool would leave in its home.
  await writeFile(join(home, ARTIFACT_FILE_NAME), result);
});
afterAll(async () => {
  await rm(binDir, { recursive: true, force: true });
  await rm(home, { recursive: true, force: true });
});

/** The argv a shell passes to aiorg when it runs the example as written. */
const shellArgv = (example: string): readonly string[] => {
  const result = spawnSync("sh", ["-c", example], {
    encoding: "utf8",
    env: { PATH: [binDir, process.env["PATH"] ?? "/usr/bin:/bin"].join(delimiter) },
  });
  expect(result.status, result.stderr).toBe(0);
  return result.stdout.split("\0").slice(0, -1);
};

it.each(assignments.map((assignment) => [assignment.kind, assignment] as const))(
  "every aiorg example of %s runs as written with ids from the environment",
  async (_kind, assignment) => {
    const text = describeAssignment(assignment, "REQUEST-1", places, home);
    const examples = [...text.matchAll(/`aiorg ([^`]*)`/g)].map((match) => match[0].slice(1, -1));
    expect(examples.length).toBeGreaterThan(0);
    for (const example of examples) {
      const posted: { path: string; body: unknown }[] = [];
      const errors: string[] = [];
      const code = await runCli({
        argv: shellArgv(example),
        env: {
          AIORG_TASK_ID: taskId,
          AIORG_ESCALATION_ID: escalationId,
          AIORG_API_SOCKET: "/sock",
        },
        post: (path, body) => {
          posted.push({ path, body });
          return Promise.resolve({ status: 500, json: {} });
        },
        readTextFile: readFileInHome(home),
        out: () => undefined,
        err: (line) => errors.push(line),
      });
      // The stubbed server answers 500: a well-formed example ends refused, never as usage.
      expect(code, `${example}\n${errors.join("\n")}`).not.toBe(EXIT_USAGE);
      expect(posted, example).toHaveLength(1);
      const target = assignment.kind === "decision-recorded" ? escalationId : taskId;
      expect(posted[0]?.path, example).toContain(`/${target}/`);
    }
  },
);

it.each(
  assignments
    .filter((assignment) => assignment.role === "executor")
    .map((assignment) => [assignment.kind, assignment] as const),
)(
  "%s reports the written result file with headings and tables unchanged",
  async (_kind, assignment) => {
    const text = describeAssignment(assignment, "REQUEST-1", places, home);
    const report = /`(aiorg report --artifact-file [^`]*)`/.exec(text)?.[1] ?? "";
    const argv = shellArgv(report);
    expect(argv).toEqual(["report", "--artifact-file", join(home, ARTIFACT_FILE_NAME)]);
    const posted: unknown[] = [];
    await runCli({
      argv,
      env: { AIORG_TASK_ID: taskId, AIORG_API_SOCKET: "/sock" },
      post: (_path, body) => {
        posted.push(body);
        return Promise.resolve({ status: 500, json: {} });
      },
      readTextFile: readFileInHome(home),
      out: () => undefined,
      err: () => undefined,
    });
    expect(posted).toEqual([{ artifact: result }]);
  },
);

it("passes a short one-line result directly as written", () => {
  const [assignment] = assignments;
  if (assignment === undefined) throw new Error("fixture missing");
  const text = describeAssignment(assignment, "REQUEST-1", places, home);
  const report = /`(aiorg report --artifact '[^`]*)`/.exec(text)?.[1] ?? "";
  expect(shellArgv(report)).toEqual(["report", "--artifact", "All three milestones are complete."]);
});

it("refuses a FIFO given as the result file without blocking", async () => {
  const fifo = join(home, "fifo");
  expect(spawnSync("mkfifo", [fifo]).status).toBe(0);
  await expect(readFileInHome(home)(fifo)).rejects.toThrow("not a regular file");
});
