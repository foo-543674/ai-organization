import { describe, expect, it } from "vitest";
import {
  FORWARDED_ITEMS_MAX,
  formatTarget,
  isListedAuthor,
  loginsToCheck,
  parseTarget,
  QUOTED_COMMENT_CHARS,
  resolvesAfterReply,
  sortDiscussion,
  type PullRequestDiscussion,
  type ReadComment,
  type ReadThread,
  type WriteAccess,
} from "./pull-request-discussion.js";

const listed = [{ login: "owner", id: 1 }, { login: "reviewer[bot]" }];
const url = (id: number) => `https://github.example/o/r/pull/7#c${String(id)}`;
/** A comment by `login`; the text is kept only for listed authors, as the reading does. */
const by = (login: string, id: number, body = `text ${String(id)}`): ReadComment => ({
  id,
  author: login === "owner" ? { login, id: 1 } : { login },
  url: url(id),
  ...(isListedAuthor(login === "owner" ? { login, id: 1 } : { login }, listed) ? { body } : {}),
});
const thread = (id: string, comments: readonly ReadComment[], resolved = false): ReadThread => ({
  id,
  resolved,
  comments,
});
const discussion = (parts: Partial<PullRequestDiscussion>): PullRequestDiscussion => ({
  threads: [],
  reviews: [],
  comments: [],
  ...parts,
});
const sort = (
  read: PullRequestDiscussion,
  handled: readonly string[] = [],
  access: Readonly<Record<string, WriteAccess>> = {},
) =>
  sortDiscussion(read, {
    listed,
    handled: new Set(handled),
    access: new Map(Object.entries(access)),
  });

describe("isListedAuthor", () => {
  it("matches the login whatever its case, never another login", () => {
    expect(isListedAuthor({ login: "Reviewer[BOT]" }, listed)).toBe(true);
    expect(isListedAuthor({ login: "reviewer" }, listed)).toBe(false);
  });

  it("requires the id too when the list names one", () => {
    expect(isListedAuthor({ login: "owner", id: 1 }, listed)).toBe(true);
    expect(isListedAuthor({ login: "owner", id: 2 }, listed)).toBe(false);
    expect(isListedAuthor({ login: "owner" }, listed)).toBe(false);
  });
});

describe("targets", () => {
  it.each(["thread:PRRT_kwDOAbc-_=", "review:42", "comment:1"])("reads %s back", (raw) => {
    const target = parseTarget(raw);
    expect(target).toBeDefined();
    if (target !== undefined) expect(formatTarget(target)).toBe(raw);
  });

  it.each(["thread:", "thread:a b", "review:0", "comment:-1", "comment:1x", "issue:1", ""])(
    "refuses %j",
    (raw) => {
      expect(parseTarget(raw)).toBeUndefined();
    },
  );
});

describe("sortDiscussion", () => {
  it("hands an unresolved thread with a listed author's new comment to the executor, quoting only listed authors", () => {
    const sorted = sort(
      discussion({
        threads: [thread("T1", [by("reviewer[bot]", 1), by("passerby", 2), by("owner", 3)])],
      }),
    );
    expect(sorted.forward).toEqual([
      {
        target: { kind: "thread", id: "T1" },
        comments: [
          { key: "thread-comment:1", author: "reviewer[bot]", url: url(1), body: "text 1" },
          { key: "thread-comment:3", author: "owner", url: url(3), body: "text 3" },
        ],
      },
    ]);
    expect(sorted.ownerThreads).toEqual([]);
    expect(sorted.dismiss).toEqual([]);
  });

  it("hands nothing again once its comments are handled, and leaves resolved threads alone", () => {
    const sorted = sort(
      discussion({
        threads: [
          thread("T1", [by("reviewer[bot]", 1), by("aiorg[bot]", 2)]),
          thread("T2", [by("reviewer[bot]", 3)], true),
        ],
        reviews: [{ ...by("owner", 4), state: "COMMENTED" }],
        comments: [by("owner", 5)],
      }),
      ["thread-comment:1", "thread-comment:2", "review:4", "comment:5"],
    );
    expect(sorted.forward).toEqual([]);
    // T1 is still open after the reply with nobody else in it: the owner decides.
    expect(sorted.ownerThreads.map((item) => item.id)).toEqual(["T1"]);
    expect(sorted.dismiss).toEqual([]);
  });

  it("hands the listed authors' reviews with text and conversation comments, not anyone else's", () => {
    const sorted = sort(
      discussion({
        reviews: [
          { ...by("reviewer[bot]", 1, "Minor: rename it"), state: "COMMENTED" },
          { ...by("owner", 2, "  "), state: "APPROVED" },
          { ...by("passerby", 3), state: "CHANGES_REQUESTED" },
        ],
        comments: [by("owner", 4), by("passerby", 5)],
      }),
    );
    expect(sorted.forward.map((item) => formatTarget(item.target))).toEqual([
      "review:1",
      "comment:4",
    ]);
  });

  it("asks GitHub about the outsiders of threads with nothing new from the list, once each", () => {
    const read = discussion({
      threads: [
        thread("T1", [by("Passerby", 1), by("passerby", 2)]),
        thread("T2", [by("colleague", 3)]),
        thread("T3", [by("reviewer[bot]", 4), by("stranger", 5)]),
        thread("T4", [by("intruder", 6)], true),
      ],
    });
    expect(loginsToCheck(read, { listed, handled: new Set() })).toEqual(["colleague", "passerby"]);
  });

  it("names threads of outsiders who may write, or whose access is unknown, to the owner, without their text", () => {
    const sorted = sort(
      discussion({
        threads: [thread("T1", [by("colleague", 1)]), thread("T2", [by("ghost", 2)])],
      }),
      [],
      { colleague: "write" },
    );
    expect(sorted.ownerThreads).toEqual([
      { id: "T1", url: url(1), authors: ["colleague"], askedKey: "T1@1" },
      { id: "T2", url: url(2), authors: ["ghost"], askedKey: "T2@2" },
    ]);
    expect(JSON.stringify(sorted)).not.toContain("text");
    expect(sorted.forward).toEqual([]);
    expect(sorted.dismiss).toEqual([]);
  });

  it("resolves unread only threads every outsider of which may not write", () => {
    const sorted = sort(
      discussion({
        threads: [
          thread("T1", [by("passerby", 1), by("other", 2)]),
          thread("T2", [by("passerby", 3), by("colleague", 4)]),
          // A listed author's comment already answered, then an outsider who may not write.
          thread("T3", [by("reviewer[bot]", 5), by("aiorg[bot]", 6), by("passerby", 7)]),
        ],
      }),
      ["thread-comment:5", "thread-comment:6"],
      { passerby: "no-write", other: "no-write", colleague: "write" },
    );
    expect(sorted.dismiss.map((item) => item.id)).toEqual(["T1", "T3"]);
    expect(sorted.dismiss[0]?.authors).toEqual(["other", "passerby"]);
    expect(sorted.ownerThreads.map((item) => item.id)).toEqual(["T2"]);
    // The owner's question is quoted to the executor after the answer: only those who may write.
    expect(sorted.ownerThreads[0]?.authors).toEqual(["colleague"]);
  });

  it("asks the owner again about a thread named before only once it has a new comment", () => {
    const before = sort(discussion({ threads: [thread("T1", [by("colleague", 1)])] }), [], {
      colleague: "write",
    });
    const after = sort(
      discussion({ threads: [thread("T1", [by("colleague", 1), by("colleague", 2)])] }),
      [],
      { colleague: "write" },
    );
    expect(before.ownerThreads[0]?.askedKey).toBe("T1@1");
    expect(after.ownerThreads[0]?.askedKey).toBe("T1@2");
  });

  it(`cuts each quoted text to ${String(QUOTED_COMMENT_CHARS)} characters and hands at most ${String(FORWARDED_ITEMS_MAX)} items`, () => {
    const long = "y".repeat(QUOTED_COMMENT_CHARS + 3);
    const sorted = sort(
      discussion({
        comments: Array.from({ length: FORWARDED_ITEMS_MAX + 1 }, (_, index) =>
          by("owner", index + 1, index === 0 ? long : "short"),
        ),
      }),
    );
    expect(sorted.forward).toHaveLength(FORWARDED_ITEMS_MAX);
    expect(sorted.forward[0]?.comments[0]).toMatchObject({
      body: "y".repeat(QUOTED_COMMENT_CHARS),
      cut: 3,
    });
  });
});

describe("resolvesAfterReply", () => {
  const self = { login: "aiorg[bot]" };

  it("resolves a thread only the listed authors and the server wrote in", () => {
    expect(resolvesAfterReply([{ login: "reviewer[bot]" }, self], listed, self)).toBe(true);
  });

  it("leaves a thread anyone else wrote in open", () => {
    expect(
      resolvesAfterReply([{ login: "reviewer[bot]" }, { login: "passerby" }, self], listed, self),
    ).toBe(false);
  });
});
