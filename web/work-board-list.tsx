import type { WorkBoardTask } from "../src/contract/work-board";

type AbandonedTask = Extract<WorkBoardTask, { state: "abandoned" }>;
type AwaitingTask = Extract<WorkBoardTask, { state: "awaiting-pull-request" }>;

const RUN_ENDINGS: Readonly<Record<AbandonedTask["runEnding"], string>> = {
  "ended-without-result": "成果の報告も判断の要求もせずに終わりました",
  failed: "失敗して終わりました",
  "timed-out": "時間切れで止められました",
  "not-started": "起動できませんでした",
};

type CompletedTask = Extract<WorkBoardTask, { state: "completed" }>;

const OUTCOMES: Readonly<Record<NonNullable<CompletedTask["pullRequest"]>["outcome"], string>> = {
  merged: "をマージしました",
  closed: "は閉じられました",
  "already-in-base": "は、変更が既に base に入っていたので、本体が閉じました",
};

const describeAssignee = (task: WorkBoardTask): string => {
  switch (task.state) {
    case "unclaimed":
      return "まだ誰も引き受けていません";
    case "claimed":
      return `${task.claimedBy} が進めています`;
    case "awaiting-pull-request":
      return `${task.claimedBy} が報告し、PR の結果を待っています`;
    case "completed":
      return task.pullRequest === undefined
        ? `${task.claimedBy} が完了しました`
        : `${task.claimedBy} が完了しました (PR #${String(task.pullRequest.number)} ${OUTCOMES[task.pullRequest.outcome]})`;
    case "abandoned":
      return `${task.claimedBy} が${RUN_ENDINGS[task.runEnding]}。この仕事は止まっています (続けるにはもう一度依頼してください)`;
  }
};

const CAUSES = {
  "merge-conflict": "base のブランチと衝突していました",
  "review-comments": "一覧の書き手がコメントしていました",
  "unresolved-threads": "一覧に無い書き手の未解決のスレッドがありました",
  "merge-requirements": "マージが、オーナーにしか出せない承認や条件を待っていました",
} as const;

const describeBlocker = (blocker: NonNullable<AwaitingTask["blocker"]>): string => {
  const done =
    blocker.cause === "unresolved-threads" || blocker.cause === "merge-requirements"
      ? "判断を求めました"
      : blocker.askedOwner
        ? "同じ原因で直せなかったので、判断を求めました"
        : "遂行役に直しを頼みました";
  const cause =
    blocker.cause === "checks-failed"
      ? `そのとき通っていなかった検査: ${blocker.checks.join(", ")}`
      : CAUSES[blocker.cause];
  return `最後の止まり: ${done} (${cause})`;
};

const PullRequestLink = ({ number, url }: { readonly number: number; readonly url: string }) => (
  <a href={url} target="_blank" rel="noreferrer">
    PR #{number}
  </a>
);

/** Shows who is working on what. Pure presentation: state comes in through props. */
export const WorkBoardList = ({ tasks }: { readonly tasks: readonly WorkBoardTask[] }) =>
  tasks.length === 0 ? (
    <p>仕事はまだありません。</p>
  ) : (
    <ul aria-label="仕事の一覧">
      {tasks.map((task) => (
        <li key={task.id}>
          <span>{task.request}</span> — <span>{describeAssignee(task)}</span>
          {task.state === "awaiting-pull-request" && (
            <section aria-label="PR">
              <PullRequestLink {...task.pullRequest} />
              {task.blocker !== undefined && <p>{describeBlocker(task.blocker)}</p>}
              <pre>{task.artifact}</pre>
            </section>
          )}
          {task.state === "completed" && (
            <section aria-label="成果">
              {task.pullRequest !== undefined && <PullRequestLink {...task.pullRequest} />}
              <pre>{task.artifact}</pre>
            </section>
          )}
          {task.state === "abandoned" && task.outputTail !== "" && (
            <section aria-label="エージェントの出力の末尾">
              <pre>{task.outputTail}</pre>
            </section>
          )}
        </li>
      ))}
    </ul>
  );
