import { ESCALATION_QUESTION_MAX_LENGTH } from "../domain/escalation-question.js";
import type { TaskId } from "../domain/ids.js";
import type { PushedCommits, WorkflowFinding } from "./code-publication.js";
import type { OwnerWording } from "./owner-wording.js";

interface Wording {
  readonly notAFile: string;
  readonly head: (taskId: TaskId, commits: PushedCommits) => readonly string[];
  readonly tail: readonly string[];
  readonly more: (rest: number) => string;
}

const WORDINGS: Readonly<Record<OwnerWording, Wording>> = {
  ja: {
    notAFile: "シンボリックリンクかサブモジュール (中身を読めない)",
    head: (taskId, commits) => [
      "遂行役の push を止めて、オーナーの承認を待っています。",
      "変更された workflow (または action) が、Organization の secret に触れうる書き方を含みます (ADR 0007)。同じリポジトリのブランチの workflow は Organization の secret を読めます。",
      `Task: ${taskId}`,
      `コミット: ${commits.head} (直前の公開コミット ${commits.base})`,
      "当たった箇所 (変更後のファイル全体を、コメントも含めて文字列で見ています):",
    ],
    tail: [
      "承認すると、本体がこのコミットをそのまま push します。それまでに遂行役のコミットが変わっていたら push せず、遂行役に聞き直させます。却下すると push せず、理由を遂行役に返します。",
      '答え方: 画面の「push を承認」か「push を却下」で答えてください (API なら decision の本文に "push": "approve" か "push": "reject" を付けます)。',
    ],
    more: (rest) => `- ほか ${String(rest)} 件`,
  },
  en: {
    notAFile: "a symbolic link or a submodule (its content cannot be read)",
    head: (taskId, commits) => [
      "The executor's push is held until the owner approves it.",
      "A changed workflow (or action) is written in a way that may reach the Organization's secrets (ADR 0007). Workflows on a branch of the same repository can read the Organization's secrets.",
      `Task: ${taskId}`,
      `Commit: ${commits.head} (last public commit ${commits.base})`,
      "Findings (the whole changed file is read as text, comments included):",
    ],
    tail: [
      "If you approve, the server pushes exactly this commit. If the executor's commits changed in the meantime, nothing is pushed and the executor is asked again. If you reject, nothing is pushed and your reason goes back to the executor.",
      'How to answer: use the "push を承認" (approve) or "push を却下" (reject) button on the screen (through the API, add "push": "approve" or "push": "reject" to the decision body).',
    ],
    more: (rest) => `- ${String(rest)} more`,
  },
};

const describeFinding = (finding: WorkflowFinding, wording: Wording): string =>
  finding.kind === "term"
    ? `- ${finding.path}:${String(finding.line)} ${finding.term} | ${finding.text}`
    : `- ${finding.path} ${wording.notAFile}`;

/**
 * The owner's question for a push held because its workflow changes may reach the
 * Organization's secrets, in the owner's wording (ADR 0008 decision 8). It names the task, the
 * commits and every finding (file, line, term and the line itself), as many as fit. The pushed
 * content already passed the business-term and secret-value checks, and a workflow holds the
 * names of secrets, never their values.
 */
export const pushApprovalQuestion = (
  taskId: TaskId,
  commits: PushedCommits,
  findings: readonly WorkflowFinding[],
  ownerWording: OwnerWording,
): string => {
  const wording = WORDINGS[ownerWording];
  const head = wording.head(taskId, commits).join("\n");
  const tail = wording.tail.join("\n");
  const room = ESCALATION_QUESTION_MAX_LENGTH - head.length - tail.length - 2;
  const lines: string[] = [];
  let used = 0;
  for (const [index, finding] of findings.entries()) {
    const line = describeFinding(finding, wording);
    const rest = findings.length - index;
    const more = wording.more(rest);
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
