import type { WorkBoardTask } from "../src/contract/work-board";

type AbandonedTask = Extract<WorkBoardTask, { state: "abandoned" }>;

const RUN_ENDINGS: Readonly<Record<AbandonedTask["runEnding"], string>> = {
  "ended-without-result": "成果の報告も判断の要求もせずに終わりました",
  failed: "失敗して終わりました",
  "timed-out": "時間切れで止められました",
  "not-started": "起動できませんでした",
};

const describeAssignee = (task: WorkBoardTask): string => {
  switch (task.state) {
    case "unclaimed":
      return "まだ誰も引き受けていません";
    case "claimed":
      return `${task.claimedBy} が進めています`;
    case "completed":
      return `${task.claimedBy} が完了しました`;
    case "abandoned":
      return `${task.claimedBy} が${RUN_ENDINGS[task.runEnding]}。この仕事は止まっています (続けるにはもう一度依頼してください)`;
  }
};

/** Shows who is working on what. Pure presentation: state comes in through props. */
export const WorkBoardList = ({ tasks }: { readonly tasks: readonly WorkBoardTask[] }) =>
  tasks.length === 0 ? (
    <p>仕事はまだありません。</p>
  ) : (
    <ul aria-label="仕事の一覧">
      {tasks.map((task) => (
        <li key={task.id}>
          <span>{task.request}</span> — <span>{describeAssignee(task)}</span>
          {task.state === "completed" && (
            <section aria-label="成果">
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
