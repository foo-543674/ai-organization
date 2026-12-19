import { describe, expect, it } from "vitest";
import {
  COMMIT_MESSAGE_MAX_LENGTH,
  PULL_REQUEST_BODY_MAX_LENGTH,
  PULL_REQUEST_TITLE_MAX_LENGTH,
  REPLY_BODY_MAX_LENGTH,
  parseCommitMessage,
  parsePullRequestBody,
  parsePullRequestTitle,
  parseReplyBody,
} from "./code-change-text.js";

const refused = (field: string, reason: string) => ({
  ok: false,
  error: { kind: "invalid-code-change-text", field, reason },
});

describe("parseCommitMessage", () => {
  it("keeps a multi-line message, trimmed and with LF line breaks", () => {
    expect(parseCommitMessage("  [fix] Subject\r\n\r\nBody line\r\n")).toEqual({
      ok: true,
      value: "[fix] Subject\n\nBody line",
    });
  });

  it.each(["", "   \n\t "])("refuses an empty message %j", (raw) => {
    expect(parseCommitMessage(raw)).toEqual(refused("commit-message", "empty"));
  });

  it("accepts a message of exactly the maximum length and refuses one character more", () => {
    expect(parseCommitMessage("m".repeat(COMMIT_MESSAGE_MAX_LENGTH)).ok).toBe(true);
    expect(parseCommitMessage("m".repeat(COMMIT_MESSAGE_MAX_LENGTH + 1))).toEqual(
      refused("commit-message", "too-long"),
    );
  });

  it.each(["a\u0000b", "a\u001bb", "a\u007fb"])("refuses control characters in %j", (raw) => {
    expect(parseCommitMessage(raw)).toEqual(refused("commit-message", "control-characters"));
  });

  it("keeps tabs", () => {
    expect(parseCommitMessage("a\tb")).toEqual({ ok: true, value: "a\tb" });
  });
});

describe("parsePullRequestTitle", () => {
  it("accepts one line up to the maximum length", () => {
    expect(parsePullRequestTitle("t".repeat(PULL_REQUEST_TITLE_MAX_LENGTH)).ok).toBe(true);
    expect(parsePullRequestTitle("t".repeat(PULL_REQUEST_TITLE_MAX_LENGTH + 1))).toEqual(
      refused("pull-request-title", "too-long"),
    );
  });

  it("refuses an empty title and a title of more than one line", () => {
    expect(parsePullRequestTitle(" ")).toEqual(refused("pull-request-title", "empty"));
    expect(parsePullRequestTitle("a\nb")).toEqual(refused("pull-request-title", "multiple-lines"));
  });
});

describe("parsePullRequestBody", () => {
  it("accepts an empty body and a body of the maximum length", () => {
    expect(parsePullRequestBody("")).toEqual({ ok: true, value: "" });
    expect(parsePullRequestBody("b".repeat(PULL_REQUEST_BODY_MAX_LENGTH)).ok).toBe(true);
  });

  it("refuses a body one character over the maximum", () => {
    expect(parsePullRequestBody("b".repeat(PULL_REQUEST_BODY_MAX_LENGTH + 1))).toEqual(
      refused("pull-request-body", "too-long"),
    );
  });
});

describe("parseReplyBody", () => {
  it("accepts a reply of one character and of the maximum length", () => {
    expect(parseReplyBody("ok")).toEqual({ ok: true, value: "ok" });
    expect(parseReplyBody("r".repeat(REPLY_BODY_MAX_LENGTH)).ok).toBe(true);
  });

  it("refuses an empty reply: there is nothing to answer with", () => {
    expect(parseReplyBody(" \n ")).toEqual(refused("reply-body", "empty"));
  });

  it("refuses a reply one character over the maximum and one with control characters", () => {
    expect(parseReplyBody("r".repeat(REPLY_BODY_MAX_LENGTH + 1))).toEqual(
      refused("reply-body", "too-long"),
    );
    expect(parseReplyBody("a\u0000b")).toEqual(refused("reply-body", "control-characters"));
  });
});
