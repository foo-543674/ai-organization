import {
  authorizeAgentOperation,
  type AgentIdentity,
  type NotPermitted,
} from "../domain/agent-identity.js";
import type {
  CommitMessage,
  PullRequestBody,
  PullRequestTitle,
} from "../domain/code-change-text.js";
import type { OrganizationId, TaskId } from "../domain/ids.js";
import { err, type Result } from "../domain/result.js";
import { heldBy, type CompletionRefused } from "../domain/task.js";
import type {
  BranchPushed,
  ChecksReport,
  CodePublication,
  CommitMade,
  PublicationRefused,
  PullRequestOpened,
  TaskWork,
} from "./code-publication.js";
import type { TaskRepository } from "./task-repository.js";

export interface PublishTaskCodeDeps {
  readonly tasks: TaskRepository;
  readonly publication: CodePublication;
}

interface Caller {
  readonly organizationId: OrganizationId;
  readonly taskId: TaskId;
  readonly identity: AgentIdentity;
}

export type PublishRefused =
  NotPermitted | { readonly kind: "not-found" } | CompletionRefused | PublicationRefused;

/**
 * Lets only the executor working on the task publish its code changes: the run started for the
 * task (or resumed on it) whose agent still holds the claim.
 */
const asWorker =
  (deps: PublishTaskCodeDeps) =>
  async <T>(
    caller: Caller,
    act: (work: TaskWork) => Promise<Result<T, PublicationRefused>>,
  ): Promise<Result<T, PublishRefused>> => {
    const permission = authorizeAgentOperation(caller.identity, {
      kind: "publish",
      taskId: caller.taskId,
    });
    if (!permission.ok) return permission;
    const task = await deps.tasks.find(caller.organizationId, caller.taskId);
    if (task === undefined) return err({ kind: "not-found" });
    const held = heldBy(task, caller.identity.agentId);
    if (!held.ok) return held;
    return act({ taskId: caller.taskId, agentId: caller.identity.agentId });
  };

/** Commits every current change of the task's worktree as one new commit on its branch. */
export const commitTaskCode =
  (deps: PublishTaskCodeDeps) =>
  (
    input: Caller & { readonly message: CommitMessage; readonly replaceUnpushed: boolean },
  ): Promise<Result<CommitMade, PublishRefused>> =>
    asWorker(deps)(input, (work) =>
      deps.publication.commit(work, input.message, input.replaceUnpushed),
    );

/** Pushes the task's branch after checking its content for business terms and secrets. */
export const pushTaskCode =
  (deps: PublishTaskCodeDeps) =>
  (input: Caller): Promise<Result<BranchPushed, PublishRefused>> =>
    asWorker(deps)(input, (work) => deps.publication.push(work));

/** Opens the pull request of the task's pushed branch, or returns the one already open. */
export const openTaskPullRequest =
  (deps: PublishTaskCodeDeps) =>
  (
    input: Caller & {
      readonly title: PullRequestTitle;
      readonly body: PullRequestBody;
      readonly draft: boolean;
      readonly autoMerge: boolean;
    },
  ): Promise<Result<PullRequestOpened, PublishRefused>> =>
    asWorker(deps)(input, (work) =>
      deps.publication.openPullRequest(work, {
        title: input.title,
        body: input.body,
        draft: input.draft,
        autoMerge: input.autoMerge,
      }),
    );

/** Reports the checks of the task's last pushed commit, waiting a while for them to finish. */
export const readTaskChecks =
  (deps: PublishTaskCodeDeps) =>
  (
    input: Caller & { readonly stop?: AbortSignal },
  ): Promise<Result<ChecksReport, PublishRefused>> =>
    asWorker(deps)(input, (work) => deps.publication.readChecks(work, input.stop));
