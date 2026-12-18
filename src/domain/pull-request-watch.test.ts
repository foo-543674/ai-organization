import { describe, expect, it } from "vitest";
import {
  asksOwner,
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
