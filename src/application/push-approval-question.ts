import { ESCALATION_QUESTION_MAX_LENGTH } from "../domain/escalation-question.js";
import type { TaskId } from "../domain/ids.js";
import type { PushedCommits, WorkflowFinding } from "./code-publication.js";

const describeFinding = (finding: WorkflowFinding): string =>
  finding.kind === "term"
    ? `- ${finding.path}:${String(finding.line)} ${finding.term} | ${finding.text}`
    : `- ${finding.path} シンボリックリンクかサブモジュール (中身を読めない)`;

/**
 * The owner's question for a push held because its workflow changes may reach the
 * Organization's secrets (shown on the owner's screen, so in Japanese). It names the task, the
 * commits and every finding (file, line, term and the line itself), as many as fit. The pushed
 * content already passed the business-term and secret-value checks, and a workflow holds the
 * names of secrets, never their values.
 */
export const pushApprovalQuestion = (
  taskId: TaskId,
  commits: PushedCommits,
  findings: readonly WorkflowFinding[],
): string => {
  const head = [
    "遂行役の push を止めて、オーナーの承認を待っています。",
    "変更された workflow (または action) が、Organization の secret に触れうる書き方を含みます (ADR 0007)。同じリポジトリのブランチの workflow は Organization の secret を読めます。",
    `Task: ${taskId}`,
    `コミット: ${commits.head} (直前の公開コミット ${commits.base})`,
    "当たった箇所 (変更後のファイル全体を、コメントも含めて文字列で見ています):",
  ].join("\n");
  const tail = [
    "承認すると、本体がこのコミットをそのまま push します。それまでに遂行役のコミットが変わっていたら push せず、遂行役に聞き直させます。却下すると push せず、理由を遂行役に返します。",
    '答え方: 画面の「push を承認」か「push を却下」で答えてください (API なら decision の本文に "push": "approve" か "push": "reject" を付けます)。',
  ].join("\n");
  const room = ESCALATION_QUESTION_MAX_LENGTH - head.length - tail.length - 2;
  const lines: string[] = [];
  let used = 0;
  for (const [index, finding] of findings.entries()) {
    const line = describeFinding(finding);
    const rest = findings.length - index;
    const more = `- ほか ${String(rest)} 件`;
    // Keep room for the "and N more" line unless this is the last finding.
    const needed = used + line.length + 1 + (rest > 1 ? more.length + 1 : 0);
    if (needed > room) {
      lines.push(more);
      break;
    }
    lines.push(line);
    used += line.length + 1;
  }
  return [head, ...lines, tail].join("\n");
};
