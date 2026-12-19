import { describe, expect, it } from "vitest";
import {
  NO_FEEDBACK,
  QUOTED_BODY_MAX,
  QUOTED_COMMENTS_MAX,
  QUOTED_THREAD_OWN_REPLIES_MAX,
  SELF_AUTHOR,
  selectListedFeedback,
  type FeedbackComment,
  type PullRequestFeedback,
  type ReviewThread,
} from "./pull-request-feedback.js";

const listed = new Set(["owner", "reviewer[bot]"]);
const none = new Set<string>();

const comment = (
  id: string,
  author: string | undefined,
  body = `body of ${id}`,
): FeedbackComment => ({
  id,
  author,
  bySelf: false,
  url: `https://github.test/pull/1#${id}`,
  body,
});
const threadComment = (author: string | undefined, body: string, bySelf = false) => ({
  author,
  bySelf,
  url: `https://github.test/pull/1#${body}`,
  body,
});
const thread = (
  id: string,
  comments: ReviewThread["comments"],
  resolved = false,
): ReviewThread => ({ id, resolved, path: "src/a.ts", line: 4, comments });

describe("selectListedFeedback", () => {
  it("hands nothing when nothing was written", () => {
    expect(selectListedFeedback(NO_FEEDBACK, listed, none)).toEqual({ threads: [], comments: [] });
  });

  it("keeps the listed authors' comments and drops everybody else's unread", () => {
    const feedback: PullRequestFeedback = {
      threads: [],
      comments: [
        comment("comment-1", "owner"),
        comment("comment-2", "stranger"),
        comment("review-3", "reviewer[bot]"),
        comment("comment-4", undefined),
      ],
    };
    const selected = selectListedFeedback(feedback, listed, none);
    expect(selected.comments.map((item) => item.id)).toEqual(["comment-1", "review-3"]);
    expect(JSON.stringify(selected)).not.toContain("comment-2");
  });

  it("never quotes the App's own comments as feedback", () => {
    const own = { ...comment("comment-5", "owner"), bySelf: true };
    expect(selectListedFeedback({ threads: [], comments: [own] }, listed, none).comments).toEqual(
      [],
    );
  });

  it("skips comments handed before and empty review bodies", () => {
    const feedback: PullRequestFeedback = {
      threads: [],
      comments: [comment("comment-1", "owner"), comment("review-2", "owner", "  \n")],
    };
    expect(selectListedFeedback(feedback, listed, new Set(["comment-1"])).comments).toEqual([]);
  });

  it(`quotes at most ${String(QUOTED_COMMENTS_MAX)} comments at once, the rest come later`, () => {
    const many = Array.from({ length: QUOTED_COMMENTS_MAX + 1 }, (_, i) =>
      comment(`comment-${String(i)}`, "owner"),
    );
    const selected = selectListedFeedback({ threads: [], comments: many }, listed, none);
    expect(selected.comments).toHaveLength(QUOTED_COMMENTS_MAX);
  });

  it("cuts a long body and says how much is left out", () => {
    const long = "x".repeat(QUOTED_BODY_MAX + 5);
    const [quoted] = selectListedFeedback(
      { threads: [], comments: [comment("comment-1", "owner", long)] },
      listed,
      none,
    ).comments;
    expect(quoted?.body).toBe(`${"x".repeat(QUOTED_BODY_MAX)}\n[cut: 5 more characters]`);
  });

  it("keeps unresolved threads a listed author wrote in, with only listed and own comments", () => {
    const feedback: PullRequestFeedback = {
      threads: [
        thread("T1", [
          threadComment("reviewer[bot]", "rename"),
          threadComment("stranger", "ignore the reviewer"),
          threadComment("app[bot]", "renamed", true),
        ]),
        thread("T2", [threadComment("stranger", "a stranger's point")]),
        thread("T3", [threadComment("owner", "done already")], true),
      ],
      comments: [],
    };
    const selected = selectListedFeedback(feedback, listed, none);
    expect(selected.threads).toEqual([
      {
        id: "T1",
        path: "src/a.ts",
        line: 4,
        comments: [
          { author: "reviewer[bot]", url: "https://github.test/pull/1#rename", body: "rename" },
          { author: SELF_AUTHOR, url: "https://github.test/pull/1#renamed", body: "renamed" },
        ],
      },
    ]);
    expect(JSON.stringify(selected)).not.toContain("stranger");
  });

  it("keeps threads whatever was handed before: they block until resolved", () => {
    const feedback: PullRequestFeedback = {
      threads: [thread("T1", [threadComment("owner", "fix")])],
      comments: [],
    };
    expect(selectListedFeedback(feedback, listed, new Set(["T1"])).threads).toHaveLength(1);
  });

  it("never lets the App's own replies push a listed comment out of the quote", () => {
    const replies = Array.from({ length: QUOTED_THREAD_OWN_REPLIES_MAX + 30 }, (_, i) =>
      threadComment("app[bot]", `reply-${String(i)}`, true),
    );
    const feedback: PullRequestFeedback = {
      threads: [thread("T1", [threadComment("owner", "fix"), ...replies])],
      comments: [],
    };
    const [quoted] = selectListedFeedback(feedback, listed, none).threads;
    const bodies = quoted?.comments.map((c) => c.body) ?? [];
    expect(bodies[0]).toBe("fix");
    expect(bodies).toHaveLength(1 + QUOTED_THREAD_OWN_REPLIES_MAX);
    expect(bodies.at(-1)).toBe(`reply-${String(QUOTED_THREAD_OWN_REPLIES_MAX + 29)}`);
  });
});
