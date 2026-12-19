import { err, ok, type Result } from "./result.js";

declare const brand: unique symbol;

/** The message an executor writes for a commit of its task's code changes. */
export type CommitMessage = string & { readonly [brand]: "CommitMessage" };
/** The one-line title of the pull request that proposes a task's code changes. */
export type PullRequestTitle = string & { readonly [brand]: "PullRequestTitle" };
/** The description of the pull request that proposes a task's code changes. */
export type PullRequestBody = string & { readonly [brand]: "PullRequestBody" };
/** The executor's reply to a listed author's feedback on its pull request (ADR 0008). */
export type ReplyBody = string & { readonly [brand]: "ReplyBody" };

export interface InvalidCodeChangeText {
  readonly kind: "invalid-code-change-text";
  readonly field: "commit-message" | "pull-request-title" | "pull-request-body" | "reply-body";
  readonly reason: "empty" | "too-long" | "control-characters" | "multiple-lines";
}

export const COMMIT_MESSAGE_MAX_LENGTH = 10_000;
export const PULL_REQUEST_TITLE_MAX_LENGTH = 256;
export const PULL_REQUEST_BODY_MAX_LENGTH = 60_000;
/** Below GitHub's limit of 65536 characters for a comment, with room for the reference line. */
export const REPLY_BODY_MAX_LENGTH = 60_000;

/** Control characters other than tab and line breaks (NUL would cut a git message short). */
// eslint-disable-next-line no-control-regex -- matching control characters is the point
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

const parseText = (
  field: InvalidCodeChangeText["field"],
  raw: string,
  maxLength: number,
  allowEmpty: boolean,
): Result<string, InvalidCodeChangeText> => {
  const value = raw.replace(/\r\n?/g, "\n").trim();
  const refuse = (reason: InvalidCodeChangeText["reason"]) =>
    err({ kind: "invalid-code-change-text", field, reason } as const);
  if (value.length === 0 && !allowEmpty) return refuse("empty");
  if (value.length > maxLength) return refuse("too-long");
  if (CONTROL.test(value)) return refuse("control-characters");
  return ok(value);
};

export const parseCommitMessage = (raw: string): Result<CommitMessage, InvalidCodeChangeText> =>
  parseText("commit-message", raw, COMMIT_MESSAGE_MAX_LENGTH, false) as Result<
    CommitMessage,
    InvalidCodeChangeText
  >;

export const parsePullRequestTitle = (
  raw: string,
): Result<PullRequestTitle, InvalidCodeChangeText> => {
  const parsed = parseText("pull-request-title", raw, PULL_REQUEST_TITLE_MAX_LENGTH, false);
  if (parsed.ok && parsed.value.includes("\n"))
    return err({
      kind: "invalid-code-change-text",
      field: "pull-request-title",
      reason: "multiple-lines",
    });
  return parsed as Result<PullRequestTitle, InvalidCodeChangeText>;
};

/** An empty body is allowed: the repository's rules decide whether a description is needed. */
export const parsePullRequestBody = (raw: string): Result<PullRequestBody, InvalidCodeChangeText> =>
  parseText("pull-request-body", raw, PULL_REQUEST_BODY_MAX_LENGTH, true) as Result<
    PullRequestBody,
    InvalidCodeChangeText
  >;

export const parseReplyBody = (raw: string): Result<ReplyBody, InvalidCodeChangeText> =>
  parseText("reply-body", raw, REPLY_BODY_MAX_LENGTH, false) as Result<
    ReplyBody,
    InvalidCodeChangeText
  >;
