import { describe, expect, it } from "vitest";
import type { AgentOutputTail } from "./agent-output-tail.js";
import { ARTIFACT_TEXT_MAX_LENGTH, type ArtifactText } from "./artifact-text.js";
import type { AgentId, OrganizationId, TaskId } from "./ids.js";
import type { RequestText } from "./request-text.js";
import {
  abandonTask,
  adoptPullRequest,
  claimTask,
  heldBy,
  openTask,
  reportTask,
  settlePullRequest,
  withServerNote,
  type Task,
} from "./task.js";

/** A report without a pull request completes the task. */
const completeTask = (task: Task, agentId: AgentId, artifact: ArtifactText, at: Date) =>
  reportTask(task, agentId, artifact, at, undefined);

const facts = {
  id: "t-1" as TaskId,
  organizationId: "org" as OrganizationId,
  request: "調べて" as RequestText,
  createdAt: new Date("2026-12-14T00:00:00Z"),
};
const alice = "agent-a" as AgentId;
const bob = "agent-b" as AgentId;
const at = new Date("2026-12-14T00:01:00Z");

describe("claimTask", () => {
  it("lets an agent claim an unclaimed task", () => {
    const result = claimTask(openTask(facts), alice, at);
    expect(result).toEqual({
      ok: true,
      value: { ...facts, state: "claimed", claimedBy: alice, claimedAt: at },
    });
  });

  it("refuses a second claim and names the agent that holds the task", () => {
    const first = claimTask(openTask(facts), alice, at);
    if (!first.ok) throw new Error("first claim should succeed");
    expect(claimTask(first.value, bob, at)).toEqual({
      ok: false,
      error: { kind: "already-claimed", claimedBy: alice },
    });
  });

  it("refuses a repeated claim by the same agent as already claimed", () => {
    const first = claimTask(openTask(facts), alice, at);
    if (!first.ok) throw new Error("first claim should succeed");
    expect(claimTask(first.value, alice, at).ok).toBe(false);
  });

  it("refuses to claim a completed task and names the agent that did it", () => {
    expect(claimTask(completedByAlice(), bob, at)).toEqual({
      ok: false,
      error: { kind: "already-claimed", claimedBy: alice },
    });
  });
});

const artifact = "まとめた" as ArtifactText;
const done = new Date("2026-12-14T00:02:00Z");

const claimedByAlice = () => {
  const claimed = claimTask(openTask(facts), alice, at);
  if (!claimed.ok) throw new Error("claim should succeed");
  return claimed.value;
};

const completedByAlice = () => {
  const completed = completeTask(claimedByAlice(), alice, artifact, done);
  if (!completed.ok) throw new Error("completion should succeed");
  return completed.value;
};

describe("completeTask", () => {
  it("lets the agent that claimed the task complete it with an artifact", () => {
    expect(completeTask(claimedByAlice(), alice, artifact, done)).toEqual({
      ok: true,
      value: {
        ...facts,
        state: "completed",
        claimedBy: alice,
        claimedAt: at,
        completedAt: done,
        artifact,
      },
    });
  });

  it("refuses to complete a task nobody claimed", () => {
    expect(completeTask(openTask(facts), alice, artifact, done)).toEqual({
      ok: false,
      error: { kind: "not-claimed" },
    });
  });

  it("refuses a completion by an agent that did not claim the task", () => {
    expect(completeTask(claimedByAlice(), bob, artifact, done)).toEqual({
      ok: false,
      error: { kind: "claimed-by-another-agent", claimedBy: alice },
    });
  });

  it("refuses to complete a task twice", () => {
    expect(completeTask(completedByAlice(), alice, artifact, done)).toEqual({
      ok: false,
      error: { kind: "already-completed" },
    });
  });
});

const ending = {
  runEnding: "ended-without-result",
  outputTail: "コンテキストを読めませんでした" as AgentOutputTail,
} as const;
const stopped = new Date("2026-12-14T00:03:00Z");

const abandonedByAlice = () => {
  const abandoned = abandonTask(claimedByAlice(), alice, ending, stopped);
  if (!abandoned.ok) throw new Error("abandonment should succeed");
  return abandoned.value;
};

describe("abandonTask", () => {
  it("records why the claiming agent's run ended without a result", () => {
    expect(abandonTask(claimedByAlice(), alice, ending, stopped)).toEqual({
      ok: true,
      value: {
        ...facts,
        ...ending,
        state: "abandoned",
        claimedBy: alice,
        claimedAt: at,
        abandonedAt: stopped,
      },
    });
  });

  it("refuses to abandon a task nobody claimed", () => {
    expect(abandonTask(openTask(facts), alice, ending, stopped)).toEqual({
      ok: false,
      error: { kind: "not-claimed" },
    });
  });

  it("refuses to abandon a task for an agent that did not claim it", () => {
    expect(abandonTask(claimedByAlice(), bob, ending, stopped)).toEqual({
      ok: false,
      error: { kind: "claimed-by-another-agent", claimedBy: alice },
    });
  });

  it("refuses to abandon a completed task", () => {
    expect(abandonTask(completedByAlice(), alice, ending, stopped)).toEqual({
      ok: false,
      error: { kind: "already-completed" },
    });
  });

  it("refuses to abandon a task twice", () => {
    expect(abandonTask(abandonedByAlice(), alice, ending, stopped)).toEqual({
      ok: false,
      error: { kind: "abandoned" },
    });
  });

  it("refuses a late completion of an abandoned task", () => {
    expect(completeTask(abandonedByAlice(), alice, artifact, done)).toEqual({
      ok: false,
      error: { kind: "abandoned" },
    });
  });

  it("refuses a claim of an abandoned task and names the agent that had it", () => {
    expect(claimTask(abandonedByAlice(), bob, at)).toEqual({
      ok: false,
      error: { kind: "already-claimed", claimedBy: alice },
    });
  });
});

describe("heldBy", () => {
  it("gives the task back while the agent that claimed it works on it", () => {
    const task = claimedByAlice();
    expect(heldBy(task, alice)).toEqual({ ok: true, value: task });
  });

  it("refuses an agent that does not hold the task and names the one that does", () => {
    expect(heldBy(claimedByAlice(), bob)).toEqual({
      ok: false,
      error: { kind: "claimed-by-another-agent", claimedBy: alice },
    });
  });

  it.each([
    ["unclaimed", () => openTask(facts), "not-claimed"],
    ["completed", completedByAlice, "already-completed"],
    ["abandoned", abandonedByAlice, "abandoned"],
  ] as const)("refuses a %s task", (_state, task, kind) => {
    expect(heldBy(task(), alice)).toEqual({ ok: false, error: { kind } });
  });

  it("gives back a task awaiting its pull request to the agent that claimed it", () => {
    const task = awaitingByAlice();
    expect(heldBy(task, alice)).toEqual({ ok: true, value: task });
    expect(heldBy(task, bob)).toEqual({
      ok: false,
      error: { kind: "claimed-by-another-agent", claimedBy: alice },
    });
  });
});

const pullRequest = { number: 7, url: "https://github.example/octo/fixture/pull/7" };
const awaitingByAlice = () => {
  const reported = reportTask(claimedByAlice(), alice, artifact, done, pullRequest);
  if (!reported.ok || reported.value.state !== "awaiting-pull-request")
    throw new Error("the report should make the task wait");
  return reported.value;
};
const merged = new Date("2026-12-14T00:09:00Z");

describe("reportTask with the task's pull request (ADR 0008)", () => {
  it("makes a claimed task wait for its open pull request instead of completing it", () => {
    expect(reportTask(claimedByAlice(), alice, artifact, done, pullRequest)).toEqual({
      ok: true,
      value: {
        ...facts,
        state: "awaiting-pull-request",
        claimedBy: alice,
        claimedAt: at,
        reportedAt: done,
        artifact,
        pullRequest,
      },
    });
  });

  it("replaces the artifact when the agent reports again while the task waits", () => {
    const again = new Date("2026-12-14T00:05:00Z");
    const fixed = "直した" as ArtifactText;
    expect(reportTask(awaitingByAlice(), alice, fixed, again, undefined)).toEqual({
      ok: true,
      value: { ...awaitingByAlice(), reportedAt: again, artifact: fixed },
    });
  });

  it("refuses a report by another agent while the task waits", () => {
    expect(reportTask(awaitingByAlice(), bob, artifact, done, pullRequest)).toEqual({
      ok: false,
      error: { kind: "claimed-by-another-agent", claimedBy: alice },
    });
  });

  it("refuses to abandon a task awaiting its pull request", () => {
    expect(abandonTask(awaitingByAlice(), alice, ending, stopped)).toEqual({
      ok: false,
      error: { kind: "awaiting-pull-request" },
    });
  });
});

describe("settlePullRequest", () => {
  it.each(["merged", "closed"] as const)(
    "completes a waiting task with its last report when the pull request was %s",
    (outcome) => {
      expect(settlePullRequest(awaitingByAlice(), outcome, merged)).toEqual({
        ok: true,
        value: {
          ...facts,
          state: "completed",
          claimedBy: alice,
          claimedAt: at,
          completedAt: merged,
          artifact,
          pullRequest: { ...pullRequest, outcome },
        },
      });
    },
  );

  it.each([
    ["unclaimed", () => openTask(facts)],
    ["claimed", claimedByAlice],
    ["completed", completedByAlice],
    ["abandoned", abandonedByAlice],
  ] as const)("refuses a %s task", (state, task) => {
    expect(settlePullRequest(task(), "merged", merged)).toEqual({
      ok: false,
      error: { kind: "not-awaiting-pull-request", state },
    });
  });

  it("keeps the last report and puts the server's note under it (ADR 0008 decision 27)", () => {
    const settled = settlePullRequest(awaitingByAlice(), "already-in-base", merged, "closed it");
    expect(settled).toMatchObject({
      ok: true,
      value: {
        artifact: `${artifact}\n\n---\nclosed it`,
        pullRequest: { ...pullRequest, outcome: "already-in-base" },
      },
    });
  });
});

describe("withServerNote", () => {
  it("leaves a short report whole", () => {
    expect(withServerNote("report" as ArtifactText, "note")).toBe("report\n\n---\nnote");
  });

  it("cuts the report, never the note, to stay within the artifact's length", () => {
    const long = "r".repeat(ARTIFACT_TEXT_MAX_LENGTH) as ArtifactText;
    const noted = withServerNote(long, "note");
    expect(noted).toHaveLength(ARTIFACT_TEXT_MAX_LENGTH);
    expect(noted.endsWith("r\n\n---\nnote")).toBe(true);
  });

  it("keeps at least half the length for the report when the note is long", () => {
    const long = "r".repeat(ARTIFACT_TEXT_MAX_LENGTH) as ArtifactText;
    const noted = withServerNote(long, "n".repeat(ARTIFACT_TEXT_MAX_LENGTH));
    expect(noted).toHaveLength(ARTIFACT_TEXT_MAX_LENGTH);
    expect(noted.indexOf("\n\n---\n")).toBe(ARTIFACT_TEXT_MAX_LENGTH / 2 - "\n\n---\n".length);
  });
});

describe("adoptPullRequest (ADR 0008 migration)", () => {
  it("puts a task completed without a pull request back on its open one, held by the same agent", () => {
    expect(adoptPullRequest(completedByAlice(), pullRequest)).toEqual({
      ok: true,
      value: {
        ...facts,
        state: "awaiting-pull-request",
        claimedBy: alice,
        claimedAt: at,
        reportedAt: done,
        artifact,
        pullRequest,
      },
    });
  });

  it("lets the adopted task be settled like one that reported with its pull request", () => {
    const adopted = adoptPullRequest(completedByAlice(), pullRequest);
    if (!adopted.ok) throw new Error("adoption should succeed");
    expect(settlePullRequest(adopted.value, "merged", merged)).toEqual(
      settlePullRequest(awaitingByAlice(), "merged", merged),
    );
  });

  it("refuses a task completed with its pull request's outcome", () => {
    const settled = settlePullRequest(awaitingByAlice(), "merged", merged);
    if (!settled.ok) throw new Error("settlement should succeed");
    expect(adoptPullRequest(settled.value, pullRequest)).toEqual({
      ok: false,
      error: { kind: "not-completed-without-pull-request" },
    });
  });

  it.each([
    ["unclaimed", () => openTask(facts)],
    ["claimed", claimedByAlice],
    ["awaiting", awaitingByAlice],
    ["abandoned", abandonedByAlice],
  ] as const)("refuses a %s task", (_state, task) => {
    expect(adoptPullRequest(task(), pullRequest)).toEqual({
      ok: false,
      error: { kind: "not-completed-without-pull-request" },
    });
  });
});
