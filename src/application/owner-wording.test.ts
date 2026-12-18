import { describe, expect, it } from "vitest";
import type { TaskId } from "../domain/ids.js";
import { ownerWordingOf } from "./owner-wording.js";
import { pushApprovalQuestion } from "./push-approval-question.js";

// The server's own questions to the owner follow `ownerLanguage` (ADR 0008 decision 8).

describe("ownerWordingOf", () => {
  it("keeps Japanese when no owner language is configured", () => {
    expect(ownerWordingOf(undefined)).toEqual({ wording: "ja", recognized: true });
  });

  it.each(["Japanese", "ja", "日本語", " japanese "])("reads %j as Japanese", (language) => {
    expect(ownerWordingOf(language)).toEqual({ wording: "ja", recognized: true });
  });

  it.each(["English", "en"])("reads %j as English", (language) => {
    expect(ownerWordingOf(language)).toEqual({ wording: "en", recognized: true });
  });

  it("falls back to English for a language without built-in wording, and says so", () => {
    expect(ownerWordingOf("Deutsch")).toEqual({ wording: "en", recognized: false });
  });
});

describe("pushApprovalQuestion", () => {
  const taskId = "t-1" as TaskId;
  const commits = { head: "b".repeat(40), base: "a".repeat(40) };
  const findings = [
    {
      kind: "term",
      path: ".github/workflows/deploy.yml",
      line: 6,
      term: "secrets",
      text: "run: echo ${{ secrets.DEPLOY_TOKEN }}",
    },
    { kind: "not-a-file", path: ".github/actions/link" },
  ] as const;

  it("asks in Japanese with the Japanese wording", () => {
    const question = pushApprovalQuestion(taskId, commits, findings, "ja");
    expect(question).toContain("遂行役の push を止めて、オーナーの承認を待っています。");
    expect(question).toContain(".github/workflows/deploy.yml:6 secrets");
    expect(question).toContain("シンボリックリンクかサブモジュール");
  });

  it("asks in English with the English wording, naming the screen's buttons", () => {
    const question = pushApprovalQuestion(taskId, commits, findings, "en");
    expect(question).toContain("The executor's push is held until the owner approves it.");
    expect(question).toContain(`Commit: ${commits.head} (last public commit ${commits.base})`);
    expect(question).toContain(".github/workflows/deploy.yml:6 secrets");
    expect(question).toContain(".github/actions/link a symbolic link or a submodule");
    expect(question).toContain('"push を承認" (approve)');
    expect(question).not.toContain("オーナーの承認を待っています");
  });
});
