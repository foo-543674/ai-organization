import { describe, expect, it } from "vitest";
import { SELF_AUTHOR, type QuotedComment, type QuotedThread } from "./pull-request-feedback.js";
import {
  asksOwner,
  blockerOf,
  causeKeyOf,
  checksFailed,
  decideWatchStep,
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
});
const handedBack = (overrides: Partial<LastHandoff> = {}): LastHandoff => ({
  causeKey: causeKeyOf(checksFailed(["gates"])),
  head,
  toExecutor: true,
  runEnded: false,
  ...overrides,
});

const comment = (id: string): QuotedComment => ({
  id,
  author: "reviewer[bot]",
  url: `https://github.test/pull/1#${id}`,
  body: "Please rename this.",
});
const thread = (id: string, ...urls: string[]): QuotedThread => ({
  id,
  path: "src/a.ts",
  line: 3,
  comments: urls.map((url) => ({ author: "reviewer[bot]", url, body: "Rename this." })),
});
const open = (checks: "pending" | "success" | "failure" = "success"): PullRequestObservation => ({
  state: "open",
  head,
  checks,
  failedChecks: checks === "failure" ? ["gates"] : [],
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
        observation: { state: "open", head, checks, failedChecks: [] },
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

describe("decideWatchStep with the listed authors' feedback", () => {
  it("hands new comments back at once, even while the checks are pending", () => {
    const listed = { threads: [], comments: [comment("comment-7")] };
    expect(
      decideWatchStep({
        observation: open("pending"),
        last: undefined,
        awaitsDecision: false,
        listed,
      }),
    ).toEqual({ kind: "blocked", blocker: blockerOf([], listed), head });
  });

  it("hands new comments back even while the run on the same cause goes on", () => {
    const listed = { threads: [thread("T1", "u1")], comments: [comment("comment-8")] };
    const last = handedBack({ causeKey: causeKeyOf(blockerOf([], { ...listed, comments: [] })) });
    expect(decideWatchStep({ observation: open(), last, awaitsDecision: false, listed }).kind).toBe(
      "blocked",
    );
  });

  it("hands nothing back while a question waits for the owner, new comments included", () => {
    const listed = { threads: [], comments: [comment("comment-9")] };
    expect(
      decideWatchStep({ observation: open(), last: undefined, awaitsDecision: true, listed }),
    ).toEqual({ kind: "none" });
  });

  it("hands an unresolved thread back though the checks passed", () => {
    const listed = { threads: [thread("T1", "u1")], comments: [] };
    expect(
      decideWatchStep({ observation: open(), last: undefined, awaitsDecision: false, listed }),
    ).toEqual({ kind: "blocked", blocker: blockerOf([], listed), head });
  });

  it("does not hand the same unresolved thread back while the run on it goes on", () => {
    const listed = { threads: [thread("T1", "u1")], comments: [] };
    const last = handedBack({ causeKey: causeKeyOf(blockerOf([], listed)) });
    expect(decideWatchStep({ observation: open(), last, awaitsDecision: false, listed })).toEqual({
      kind: "none",
    });
  });

  it("hands a thread back at once when a listed author wrote in it again", () => {
    const before = { threads: [thread("T1", "u1")], comments: [] };
    const listed = { threads: [thread("T1", "u1", "u2")], comments: [] };
    const last = handedBack({ causeKey: causeKeyOf(blockerOf([], before)) });
    expect(decideWatchStep({ observation: open(), last, awaitsDecision: false, listed }).kind).toBe(
      "blocked",
    );
  });

  it("keeps failing checks and threads in one cause", () => {
    const listed = { threads: [thread("T1", "u1")], comments: [] };
    const step = decideWatchStep({
      observation: open("failure"),
      last: undefined,
      awaitsDecision: false,
      listed,
    });
    expect(step).toEqual({ kind: "blocked", blocker: blockerOf(["gates"], listed), head });
  });
});

describe("causeKeyOf", () => {
  it("keeps the key of failing checks alone as ADR 0008's first cut stored it", () => {
    expect(causeKeyOf(checksFailed(["gates"]))).toBe('checks-failed:["gates"]');
  });

  it("does not depend on new comments", () => {
    expect(
      causeKeyOf(blockerOf(["gates"], { threads: [], comments: [comment("comment-1")] })),
    ).toBe(causeKeyOf(checksFailed(["gates"])));
  });

  it("names the same threads the same whatever their order", () => {
    expect(
      causeKeyOf(blockerOf([], { threads: [thread("T2", "b"), thread("T1", "a")], comments: [] })),
    ).toBe(
      causeKeyOf(blockerOf([], { threads: [thread("T1", "a"), thread("T2", "b")], comments: [] })),
    );
  });

  it("does not change when the executor replies in a thread and leaves it open", () => {
    const before = thread("T1", "a");
    const replied: QuotedThread = {
      ...before,
      comments: [...before.comments, { author: SELF_AUTHOR, url: "reply", body: "Cannot." }],
    };
    expect(causeKeyOf(blockerOf([], { threads: [replied], comments: [] }))).toBe(
      causeKeyOf(blockerOf([], { threads: [before], comments: [] })),
    );
  });

  it("changes when a listed author writes again in a thread", () => {
    expect(causeKeyOf(blockerOf([], { threads: [thread("T1", "a", "b")], comments: [] }))).not.toBe(
      causeKeyOf(blockerOf([], { threads: [thread("T1", "a")], comments: [] })),
    );
  });
});

describe("asksOwner", () => {
  it.each([
    [0, false],
    [PULL_REQUEST_FIX_ATTEMPTS_MAX - 1, false],
    [PULL_REQUEST_FIX_ATTEMPTS_MAX, true],
    [PULL_REQUEST_FIX_ATTEMPTS_MAX + 1, true],
  ])("after %i hand-backs of the same cause: %s", (count, expected) => {
    expect(asksOwner(checksFailed(["gates"]), count)).toBe(expected);
  });

  it("never asks the owner about feedback the executor has not had yet", () => {
    const blocker = blockerOf([], { threads: [], comments: [comment("comment-1")] });
    expect(asksOwner(blocker, PULL_REQUEST_FIX_ATTEMPTS_MAX + 1)).toBe(false);
  });
});
