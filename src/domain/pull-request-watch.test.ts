import { describe, expect, it } from "vitest";
import type { ForwardedItem, ThreadRef } from "./pull-request-discussion.js";
import {
  asksOwner,
  causeKeyOf,
  checksFailed,
  decideWatchStep,
  mergeConflict,
  PULL_REQUEST_FIX_ATTEMPTS_MAX,
  type LastHandoff,
  type PullRequestObservation,
} from "./pull-request-watch.js";

const head = "a".repeat(40);
const failing = (checks: readonly string[], at = head): PullRequestObservation => ({
  state: "open",
  head: at,
  checks: "failure",
  failedChecks: checks,
  conflicts: "no",
});
const conflicting = (
  checks: "pending" | "success" | "failure" = "success",
  at = head,
): PullRequestObservation => ({
  state: "open",
  head: at,
  checks,
  failedChecks: checks === "failure" ? ["gates"] : [],
  conflicts: "yes",
});
const handedBack = (overrides: Partial<LastHandoff> = {}): LastHandoff => ({
  causeKey: causeKeyOf(checksFailed(["gates"])),
  head,
  toExecutor: true,
  runEnded: false,
  ...overrides,
});

describe("checksFailed", () => {
  it("names the same cause whatever the order or repetition of the checks", () => {
    expect(causeKeyOf(checksFailed(["lint", "gates", "lint"]))).toBe(
      causeKeyOf(checksFailed(["gates", "lint"])),
    );
  });

  it("tells different sets of failing checks apart", () => {
    expect(causeKeyOf(checksFailed(["gates"]))).not.toBe(
      causeKeyOf(checksFailed(["gates", "lint"])),
    );
  });
});

describe("decideWatchStep", () => {
  it.each(["merged", "closed"] as const)(
    "finishes the task when its pull request was %s",
    (state) => {
      expect(
        decideWatchStep({ observation: { state }, last: undefined, awaitsDecision: false }),
      ).toEqual({ kind: "settle", outcome: state });
    },
  );

  it("finishes the task even while a question waits for the owner", () => {
    expect(
      decideWatchStep({ observation: { state: "merged" }, last: undefined, awaitsDecision: true }),
    ).toEqual({ kind: "settle", outcome: "merged" });
  });

  it("waits to finish the task while the executor's run on the last hand-off goes on", () => {
    expect(
      decideWatchStep({
        observation: { state: "merged" },
        last: handedBack(),
        awaitsDecision: false,
      }),
    ).toEqual({ kind: "none" });
  });

  it("finishes the task once that run has ended", () => {
    expect(
      decideWatchStep({
        observation: { state: "merged" },
        last: handedBack({ runEnded: true }),
        awaitsDecision: false,
      }),
    ).toEqual({ kind: "settle", outcome: "merged" });
  });

  it("finishes the task when the last hand-off went to the owner, answered or not", () => {
    expect(
      decideWatchStep({
        observation: { state: "closed" },
        last: handedBack({ toExecutor: false }),
        awaitsDecision: false,
      }),
    ).toEqual({ kind: "settle", outcome: "closed" });
  });

  it.each(["pending", "success"] as const)("does nothing while the checks are %s", (checks) => {
    expect(
      decideWatchStep({
        observation: { state: "open", head, checks, failedChecks: [], conflicts: "no" },
        last: undefined,
        awaitsDecision: false,
      }),
    ).toEqual({ kind: "none" });
  });

  it("hands a first failure back with its sorted failing checks and head", () => {
    expect(
      decideWatchStep({
        observation: failing(["lint", "gates"]),
        last: undefined,
        awaitsDecision: false,
      }),
    ).toEqual({ kind: "blocked", blocker: checksFailed(["gates", "lint"]), head });
  });

  it("hands nothing back while a question of the task waits for the owner", () => {
    expect(
      decideWatchStep({ observation: failing(["gates"]), last: undefined, awaitsDecision: true }),
    ).toEqual({ kind: "none" });
    expect(
      decideWatchStep({ observation: conflicting(), last: undefined, awaitsDecision: true }),
    ).toEqual({ kind: "none" });
  });

  it.each(["pending", "success", "failure"] as const)(
    "hands a conflict with the base branch back first, whatever the checks (%s)",
    (checks) => {
      expect(
        decideWatchStep({
          observation: conflicting(checks),
          last: undefined,
          awaitsDecision: false,
        }),
      ).toEqual({ kind: "blocked", blocker: mergeConflict, head });
    },
  );

  it("does not hand back a conflict GitHub has not worked out yet", () => {
    expect(
      decideWatchStep({
        observation: {
          state: "open",
          head,
          checks: "success",
          failedChecks: [],
          conflicts: "unknown",
        },
        last: undefined,
        awaitsDecision: false,
      }),
    ).toEqual({ kind: "none" });
  });

  it("hands the same conflict back again only once the run on it has ended", () => {
    const last = handedBack({ causeKey: causeKeyOf(mergeConflict) });
    expect(decideWatchStep({ observation: conflicting(), last, awaitsDecision: false })).toEqual({
      kind: "none",
    });
    expect(
      decideWatchStep({
        observation: conflicting(),
        last: { ...last, runEnded: true },
        awaitsDecision: false,
      }),
    ).toEqual({ kind: "blocked", blocker: mergeConflict, head });
  });

  it("hands failing checks back as a new cause once the conflict is resolved", () => {
    const last = handedBack({ causeKey: causeKeyOf(mergeConflict) });
    expect(
      decideWatchStep({
        observation: failing(["gates"], "b".repeat(40)),
        last,
        awaitsDecision: false,
      }),
    ).toEqual({ kind: "blocked", blocker: checksFailed(["gates"]), head: "b".repeat(40) });
  });

  it("does not hand the same failure of the same head back while the run on it goes on", () => {
    expect(
      decideWatchStep({
        observation: failing(["gates"]),
        last: handedBack(),
        awaitsDecision: false,
      }),
    ).toEqual({ kind: "none" });
  });

  it("hands the same failure back again once the run on it ended without changing it", () => {
    expect(
      decideWatchStep({
        observation: failing(["gates"]),
        last: handedBack({ runEnded: true }),
        awaitsDecision: false,
      }).kind,
    ).toBe("blocked");
  });

  it("hands a failure of a new head back at once", () => {
    expect(
      decideWatchStep({
        observation: failing(["gates"], "b".repeat(40)),
        last: handedBack(),
        awaitsDecision: false,
      }).kind,
    ).toBe("blocked");
  });

  it("hands a different cause on the same head back at once", () => {
    expect(
      decideWatchStep({
        observation: failing(["gates", "lint"]),
        last: handedBack(),
        awaitsDecision: false,
      }).kind,
    ).toBe("blocked");
  });
});

describe("decideWatchStep with comments (ADR 0008 decision 7)", () => {
  const item = (id: number): ForwardedItem => ({
    target: { kind: "comment", id },
    comments: [{ key: `comment:${String(id)}`, author: "owner", url: `u${String(id)}`, body: "b" }],
  });
  const thread: ThreadRef = { id: "T1", url: "u", authors: ["colleague"], askedKey: "T1@1" };
  const passing: PullRequestObservation = {
    state: "open",
    head,
    checks: "pending",
    failedChecks: [],
    conflicts: "no",
  };
  const comments = (
    forward: readonly ForwardedItem[],
    ownerThreads: readonly ThreadRef[] = [],
  ) => ({
    forward,
    ownerThreads,
  });

  it("hands the listed authors' comments back while the checks are still running", () => {
    expect(
      decideWatchStep({
        observation: passing,
        last: undefined,
        awaitsDecision: false,
        discussion: comments([item(1)]),
      }),
    ).toEqual({ kind: "blocked", blocker: { kind: "review-comments", items: [item(1)] }, head });
  });

  it("hands the comments before failed checks, and a conflict before both", () => {
    const decide = (observation: PullRequestObservation) =>
      decideWatchStep({
        observation,
        last: undefined,
        awaitsDecision: false,
        discussion: comments([item(1)]),
      });
    expect(decide(failing(["gates"]))).toMatchObject({ blocker: { kind: "review-comments" } });
    expect(decide(conflicting())).toMatchObject({ blocker: { kind: "merge-conflict" } });
  });

  it("names the same comments by the same cause whatever their order", () => {
    expect(causeKeyOf({ kind: "review-comments", items: [item(2), item(1)] })).toBe(
      causeKeyOf({ kind: "review-comments", items: [item(1), item(2)] }),
    );
  });

  it("does not hand again the comments the running run took, even after it replied to some", () => {
    const last: LastHandoff = {
      causeKey: causeKeyOf({ kind: "review-comments", items: [item(1), item(2)] }),
      head,
      toExecutor: true,
      runEnded: false,
      commentKeys: ["comment:1", "comment:2"],
    };
    expect(
      decideWatchStep({
        observation: passing,
        last,
        awaitsDecision: false,
        discussion: comments([item(2)]),
      }).kind,
    ).toBe("none");
    expect(
      decideWatchStep({
        observation: passing,
        last,
        awaitsDecision: false,
        discussion: comments([item(2), item(3)]),
      }).kind,
    ).toBe("blocked");
    expect(
      decideWatchStep({
        observation: passing,
        last: { ...last, runEnded: true },
        awaitsDecision: false,
        discussion: comments([item(2)]),
      }).kind,
    ).toBe("blocked");
  });

  it("names threads to the owner only when nothing is left for the executor", () => {
    expect(
      decideWatchStep({
        observation: passing,
        last: undefined,
        awaitsDecision: false,
        discussion: comments([], [thread]),
      }),
    ).toEqual({
      kind: "ask-owner",
      blocker: { kind: "unresolved-threads", threads: [thread] },
      head,
    });
    expect(
      decideWatchStep({
        observation: failing(["gates"]),
        last: undefined,
        awaitsDecision: false,
        discussion: comments([], [thread]),
      }).kind,
    ).toBe("blocked");
    expect(
      decideWatchStep({
        observation: passing,
        last: undefined,
        awaitsDecision: true,
        discussion: comments([item(1)], [thread]),
      }).kind,
    ).toBe("none");
  });

  it("does not name a thread to the owner while the run on the last hand-off is going (its reply may not be resolved yet)", () => {
    const last: LastHandoff = {
      causeKey: causeKeyOf({ kind: "review-comments", items: [item(1)] }),
      head,
      toExecutor: true,
      runEnded: false,
      commentKeys: ["comment:1"],
    };
    const step = (input: LastHandoff) =>
      decideWatchStep({
        observation: passing,
        last: input,
        awaitsDecision: false,
        discussion: comments([], [thread]),
      }).kind;
    expect(step(last)).toBe("none");
    expect(step({ ...last, runEnded: true })).toBe("ask-owner");
    // A question already put to the owner is not a run that is going.
    expect(step({ ...last, toExecutor: false })).toBe("ask-owner");
  });
});

describe("asksOwner", () => {
  it.each([
    [0, false],
    [PULL_REQUEST_FIX_ATTEMPTS_MAX - 1, false],
    [PULL_REQUEST_FIX_ATTEMPTS_MAX, true],
    [PULL_REQUEST_FIX_ATTEMPTS_MAX + 1, true],
  ])("after %i hand-backs of the same cause: %s", (count, expected) => {
    expect(asksOwner(count)).toBe(expected);
  });
});
