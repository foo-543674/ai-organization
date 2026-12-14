import type { WorkBoardTask } from "../src/contract/work-board";

const describeAssignee = (task: WorkBoardTask): string => {
  switch (task.state) {
    case "unclaimed":
      return "まだ誰も引き受けていません";
    case "claimed":
      return `${task.claimedBy} が進めています`;
    case "completed":
      return `${task.claimedBy} が完了しました`;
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
        </li>
      ))}
    </ul>
  );
