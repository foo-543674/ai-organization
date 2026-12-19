import { spawnSync } from "node:child_process";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AgentAssignment } from "../../src/application/agent-launcher.js";
import type { DecisionJudgment } from "../../src/domain/decision-judgment.js";
import type { DecisionReason } from "../../src/domain/decision-reason.js";
import type { EscalationQuestion } from "../../src/domain/escalation-question.js";
import type {
  AgentId,
  EscalationId,
  OrganizationId,
  PullRequestHandoffId,
  TaskId,
} from "../../src/domain/ids.js";
import type { EventId } from "../../src/domain/organization-event.js";
import { checksFailed } from "../../src/domain/pull-request-watch.js";
import type { RequestText } from "../../src/domain/request-text.js";
import { describeAssignment } from "../../src/infrastructure/agents/describe-assignment.js";

// Runs the fake executor (scripts/agents/fake-executor.sh) on the assignment text the
// dispatcher writes, with a stub aiorg that records each call instead of calling the server.
// The integration suites (mvp-loop, agent-loop) run the same script through the real server
// but are skipped where agent users cannot be switched (DR-0008); this file runs everywhere.

const script = join(import.meta.dirname, "../../scripts/agents/fake-executor.sh");
const taskId = "task" as TaskId;
const escalationId = "question" as EscalationId;
const base = { agentId: "agent" as AgentId, taskRequest: "判断: 形式を決めて" as RequestText };
const event = {
  recordedBy: { kind: "owner" },
  id: "event" as EventId,
  organizationId: "org" as OrganizationId,
  occurredAt: new Date(0),
  taskId,
} as const;
const answered = (id: string, judgment: string) =>
  ({
    id: id as EscalationId,
    organizationId: event.organizationId,
    taskId,
    raisedAt: event.occurredAt,
    raisedBy: base.agentId,
    question: "which?" as EscalationQuestion,
    state: "answered",
    decision: {
      judgment: judgment as DecisionJudgment,
      reason: "fast" as DecisionReason,
      decidedAt: event.occurredAt,
    },
  }) as const;
const resumed = (judgments: readonly string[]): AgentAssignment => ({
  ...base,
  role: "executor",
  kind: "task-resumed",
  event: { ...event, kind: "decision-recorded", escalationId },
  decisions: judgments.map((judgment, index) => answered(`question-${String(index)}`, judgment)),
});
const unclaimed: AgentAssignment = {
  ...base,
  role: "executor",
  kind: "unclaimed-task-exists",
  event: { ...event, kind: "unclaimed-task-exists" },
};
const places = { organization: "/o", owner: "/w" };

let dir = "";
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "aiorg-fake-executor-"));
  // Appends the argv it was called with, NUL-separated and ended by a record separator.
  await writeFile(
    join(dir, "aiorg"),
    "#!/bin/sh\n{ printf '%s\\0' \"$@\"; printf '\\036'; } >>\"$AIORG_STUB_LOG\"\n",
  );
  await chmod(join(dir, "aiorg"), 0o755);
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const runExecutor = async (input: string, env: Readonly<Record<string, string>>) => {
  const log = join(dir, "calls");
  await writeFile(log, "");
  const result = spawnSync("sh", [script], {
    input,
    encoding: "utf8",
    env: {
      PATH: [dir, process.env["PATH"] ?? "/usr/bin:/bin"].join(delimiter),
      AIORG_STUB_LOG: log,
      AIORG_TASK_ID: taskId,
      AIORG_CONTEXT_ORGANIZATION_DIR: join(dir, "no-context"),
      ...env,
    },
  });
  const calls = (await readFile(log, "utf8"))
    .split("\x1e")
    .slice(0, -1)
    .map((call) => call.split("\0").slice(0, -1));
  return { status: result.status, stderr: result.stderr, calls };
};

describe("fake executor resuming a task after the owner's decisions", () => {
  it("reports the first judgment without claiming, keeping its lines and backslashes", async () => {
    const judgment = "  表形式にする\\n\nただし 'A' と \"B\" を比べる  ";
    const input = describeAssignment(resumed([judgment, "ignored"]), "D-1", places, dir);
    const { status, stderr, calls } = await runExecutor(input, {
      AIORG_ESCALATION_ID: escalationId,
    });
    expect(status, stderr).toBe(0);
    expect(calls).toEqual([
      ["report", "--artifact", `fake executor resumed with the owner's judgment: ${judgment}`],
    ]);
  });

  it("fails without calling aiorg when the assignment has no 'Judgment 1' field", async () => {
    const input = describeAssignment(unclaimed, "D-1", places, dir);
    const { status, stderr, calls } = await runExecutor(input, {
      AIORG_ESCALATION_ID: escalationId,
    });
    expect(status).toBe(1);
    expect(stderr).toContain("fake executor: no 'Judgment 1' field in the resumed assignment");
    expect(calls).toEqual([]);
  });

  it("fails when the resumed assignment has no decisions", async () => {
    const input = describeAssignment(resumed([]), "D-1", places, dir);
    const { status, calls } = await runExecutor(input, { AIORG_ESCALATION_ID: escalationId });
    expect(status).toBe(1);
    expect(calls).toEqual([]);
  });

  it("reports without claiming when resumed on its blocked pull request (ADR 0008)", async () => {
    const blocked: AgentAssignment = {
      ...base,
      role: "executor",
      kind: "pull-request-blocked",
      event: {
        ...event,
        kind: "pull-request-blocked",
        handoffId: "handoff" as PullRequestHandoffId,
      },
      blocker: checksFailed(["gates"]),
      pullRequest: { number: 7, url: "https://github.example/octo/fixture/pull/7" },
    };
    const input = describeAssignment(blocked, "D-1", places, dir);
    const { status, stderr, calls } = await runExecutor(input, {});
    expect(status, stderr).toBe(0);
    expect(calls).toEqual([
      ["report", "--artifact", "fake executor resumed for a blocked pull request"],
    ]);
  });

  it("claims first and escalates when it is not given an escalation id", async () => {
    const input = describeAssignment(unclaimed, "D-1", places, dir);
    const { status, stderr, calls } = await runExecutor(input, {});
    expect(status, stderr).toBe(0);
    expect(calls).toEqual([
      ["claim"],
      ["escalate", "--question", "この依頼をどう進めるかの判断 (仮の遂行役)"],
    ]);
  });
});
