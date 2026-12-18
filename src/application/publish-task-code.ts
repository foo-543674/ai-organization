import {
  authorizeAgentOperation,
  type AgentIdentity,
  type NotPermitted,
} from "../domain/agent-identity.js";
import type { Clock } from "../domain/clock.js";
import type {
  CommentReplyText,
  CommitMessage,
  PullRequestBody,
  PullRequestTitle,
} from "../domain/code-change-text.js";
import {
  formatTarget,
  keysOf,
  resolvesAfterReply,
  type CommentTarget,
  type ListedAuthor,
} from "../domain/pull-request-discussion.js";
import { raiseEscalation } from "../domain/escalation.js";
import { parseEscalationQuestion } from "../domain/escalation-question.js";
import type { EscalationId, OrganizationId, TaskId } from "../domain/ids.js";
import {
  keepFindings,
  nextHeldPushStep,
  type ApprovedPush,
  type PushHold,
} from "../domain/push-hold.js";
import { err, ok, type Result } from "../domain/result.js";
import { heldBy, type CompletionRefused } from "../domain/task.js";
import type {
  BranchPushed,
  BranchUpdated,
  ChecksReport,
  CodePublication,
  CommitMade,
  PublicationRefused,
  PullRequestOpened,
  PullRequestShown,
  PullRequestUpdate,
  PullRequestUpdated,
  TaskWork,
  WorkflowFinding,
} from "./code-publication.js";
import type { EscalationIdIssuer, EscalationRepository } from "./escalation-repository.js";
import type { EventIdIssuer } from "./event-log.js";
import type { OwnerWording } from "./owner-wording.js";
import { pushApprovalQuestion } from "./push-approval-question.js";
import type { PullRequestHandoffRepository } from "./pull-request-handoff-repository.js";
import type { PushHoldRepository } from "./push-hold-repository.js";
import type { TaskRepository } from "./task-repository.js";

export interface PublishTaskCodeDeps {
  readonly tasks: TaskRepository;
  readonly publication: CodePublication;
  readonly escalations: EscalationRepository;
  readonly escalationIds: EscalationIdIssuer;
  readonly eventIds: EventIdIssuer;
  readonly pushHolds: PushHoldRepository;
  readonly clock: Clock;
  /** The language of the questions the server writes to the owner itself (ADR 0008). */
  readonly ownerWording: OwnerWording;
  /** What was handed to the executor of a task's pull request, and the comments it answered. */
  readonly handoffs: PullRequestHandoffRepository;
  /** The authors whose comments go to the executor (ADR 0008 decision 7). */
  readonly commentAuthors: readonly ListedAuthor[];
}

interface Caller {
  readonly organizationId: OrganizationId;
  readonly taskId: TaskId;
  readonly identity: AgentIdentity;
}

export type PublishRefused =
  | NotPermitted
  | { readonly kind: "not-found" }
  | CompletionRefused
  | PublicationRefused
  /** The owner rejected pushing these very commits; the executor has to change them. */
  | {
      readonly kind: "push-rejected";
      readonly escalationId: EscalationId;
      readonly commit: string;
      readonly reason: string;
    }
  /** Nothing is pushed yet, and the task's push waits for the owner's approval. */
  | { readonly kind: "push-awaits-approval"; readonly escalationId: EscalationId }
  /** Every comment of the target was already answered (by an earlier reply). */
  | { readonly kind: "already-replied" };

/** What a push of the task's branch did. */
export type PushDone =
  | ({ readonly kind: "pushed" } & BranchPushed)
  | {
      /** Not pushed: the owner is asked (or was already asked) to approve these commits. */
      readonly kind: "awaiting-approval";
      readonly escalationId: EscalationId;
      readonly commit: string;
      readonly findings: readonly WorkflowFinding[];
      /** The owner approved earlier commits of the task, but the commits changed after it. */
      readonly spentApproval?: { readonly escalationId: EscalationId; readonly commit: string };
    };

/**
 * Lets only the executor working on the task publish its code changes: the run started for the
 * task (or resumed on it) whose agent still holds the claim.
 */
const asWorker =
  (deps: PublishTaskCodeDeps) =>
  async <T>(
    caller: Caller,
    act: (work: TaskWork) => Promise<Result<T, PublishRefused>>,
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

/** A refused push in one line, naming places but never refused content. */
export const describeFailure = (refused: PublicationRefused): string => {
  switch (refused.kind) {
    case "git-failed":
    case "github-failed":
    case "content-check-unavailable":
      return `${refused.kind}: ${refused.reason}`;
    case "content-refused":
      return `content-refused: ${refused.findings.map((finding) => `${finding.what} in ${finding.where}`).join("; ")}`;
    case "publication-not-configured":
    case "run-not-found":
    case "no-changes":
    case "nothing-to-push":
    case "not-pushed":
    case "pull-request-not-found":
    case "workflow-needs-approval":
    case "changed-since-approval":
    case "uncommitted-changes":
    case "comment-not-found":
      return refused.kind;
  }
};

/**
 * Pushes the commits of an approved hold, only if they are still the task's commits, and records
 * what came of it: pushed, spent (the commits changed), or not pushed (it may be tried again).
 */
export const pushApprovedHold =
  (deps: Pick<PublishTaskCodeDeps, "publication" | "pushHolds">) =>
  async (hold: PushHold): Promise<Result<BranchPushed, PublicationRefused>> => {
    const pushed = await deps.publication.push(
      { taskId: hold.taskId, agentId: hold.agentId },
      { head: hold.head, base: hold.base },
    );
    const outcome: ApprovedPush = pushed.ok
      ? { kind: "pushed" }
      : pushed.error.kind === "changed-since-approval"
        ? { kind: "changed" }
        : { kind: "not-pushed", failure: describeFailure(pushed.error) };
    await deps.pushHolds.recordPush(hold.organizationId, hold.escalationId, outcome);
    return pushed;
  };

/**
 * Pushes the task's branch after checking its content for business terms and secrets. A push
 * whose workflow changes may reach the Organization's secrets is held: the owner is asked once
 * for those commits, and the server pushes them itself if the owner approves (ADR 0007).
 *
 * Pushes of one task are taken in turn (one server process per Organization), so two concurrent
 * `aiorg push` calls cannot both read "no hold yet" and ask the owner twice (F-0004).
 */
export const pushTaskCode = (deps: PublishTaskCodeDeps) => {
  const lastPushOf = new Map<string, Promise<unknown>>();
  const inTurn = <T>(key: string, run: () => Promise<T>): Promise<T> => {
    // The stored promise never rejects, so the next push runs after this one either way.
    const queued = (lastPushOf.get(key) ?? Promise.resolve()).then(run);
    const settled = queued.catch(() => undefined);
    lastPushOf.set(key, settled);
    void settled.then(() => {
      if (lastPushOf.get(key) === settled) lastPushOf.delete(key);
    });
    return queued;
  };
  return (input: Caller): Promise<Result<PushDone, PublishRefused>> =>
    inTurn(`${input.organizationId}/${input.taskId}`, () => pushInTurn(deps, input));
};

const pushInTurn = (
  deps: PublishTaskCodeDeps,
  input: Caller,
): Promise<Result<PushDone, PublishRefused>> =>
  asWorker(deps)(input, async (work): Promise<Result<PushDone, PublishRefused>> => {
    const pushed = await deps.publication.push(work);
    if (pushed.ok) return ok({ kind: "pushed", ...pushed.value });
    if (pushed.error.kind !== "workflow-needs-approval") return pushed;
    const { commits, findings } = pushed.error;
    const latest = await deps.pushHolds.latestFor(input.organizationId, input.taskId);
    const step = nextHeldPushStep(latest, commits.head, commits.base);
    switch (step.kind) {
      case "wait":
        return ok({
          kind: "awaiting-approval",
          escalationId: step.hold.escalationId,
          commit: commits.head,
          findings,
        });
      case "refuse": {
        const asked = await deps.escalations.find(input.organizationId, step.hold.escalationId);
        return err({
          kind: "push-rejected",
          escalationId: step.hold.escalationId,
          commit: commits.head,
          reason: asked?.state === "answered" ? asked.decision.reason : "",
        });
      }
      case "push": {
        const approved = await pushApprovedHold(deps)(step.hold);
        return approved.ok ? ok({ kind: "pushed", ...approved.value }) : approved;
      }
      case "ask-owner":
        break;
    }
    const question = parseEscalationQuestion(
      pushApprovalQuestion(input.taskId, commits, findings, deps.ownerWording),
    );
    if (!question.ok) throw new Error("the push approval question does not fit");
    const task = await deps.tasks.find(input.organizationId, input.taskId);
    if (task === undefined) return err({ kind: "not-found" });
    const raisedAt = deps.clock.now();
    const escalation = raiseEscalation(task, input.identity.agentId, {
      id: deps.escalationIds.issue(),
      question: question.value,
      raisedAt,
    });
    if (!escalation.ok) return escalation;
    const raised = await deps.escalations.raise(
      escalation.value,
      {
        id: deps.eventIds.issue(),
        recordedBy: {
          kind: "agent",
          agentId: input.identity.agentId,
          role: input.identity.role,
        },
        kind: "escalation-raised",
        organizationId: task.organizationId,
        taskId: task.id,
        escalationId: escalation.value.id,
        occurredAt: raisedAt,
      },
      {
        state: "awaiting",
        escalationId: escalation.value.id,
        organizationId: task.organizationId,
        taskId: task.id,
        agentId: input.identity.agentId,
        head: commits.head,
        base: commits.base,
        ...keepFindings(findings),
      },
    );
    if (!raised.ok) return raised;
    const spent =
      latest?.state === "approved" && latest.push.kind === "changed"
        ? { spentApproval: { escalationId: latest.escalationId, commit: latest.head } }
        : {};
    return ok({
      kind: "awaiting-approval",
      escalationId: raised.value.id,
      commit: commits.head,
      findings,
      ...spent,
    });
  });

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
    asWorker(deps)(input, async (work): Promise<Result<PullRequestOpened, PublishRefused>> => {
      const opened = await deps.publication.openPullRequest(work, {
        title: input.title,
        body: input.body,
        draft: input.draft,
        autoMerge: input.autoMerge,
      });
      if (opened.ok) {
        // A report while it is open makes the task wait for its outcome (ADR 0008).
        const { number, url } = opened.value;
        await deps.tasks.recordPullRequest(
          input.organizationId,
          input.taskId,
          { number, url },
          deps.clock.now(),
        );
        return opened;
      }
      if (opened.error.kind !== "not-pushed") return opened;
      const latest = await deps.pushHolds.latestFor(input.organizationId, input.taskId);
      return latest?.state === "awaiting"
        ? err({ kind: "push-awaits-approval", escalationId: latest.escalationId })
        : opened;
    });

export const showTaskPullRequest =
  (deps: PublishTaskCodeDeps) =>
  (input: Caller): Promise<Result<PullRequestShown, PublishRefused>> =>
    asWorker(deps)(input, (work) => deps.publication.readPullRequest(work));

/** Replaces both fields of the open pull request for the claimed task. */
export const updateTaskPullRequest =
  (deps: PublishTaskCodeDeps) =>
  (input: Caller & PullRequestUpdate): Promise<Result<PullRequestUpdated, PublishRefused>> =>
    asWorker(deps)(input, (work) =>
      deps.publication.updatePullRequest(work, { title: input.title, body: input.body }),
    );

/**
 * Merges the latest base branch into the task's worktree, so the executor can fix a pull request
 * that conflicts with it (ADR 0008). The executor pushes the merge after resolving any conflict.
 */
export const updateTaskBranch =
  (deps: PublishTaskCodeDeps) =>
  (input: Caller): Promise<Result<BranchUpdated, PublishRefused>> =>
    asWorker(deps)(input, (work) => deps.publication.updateBranch(work));

/** Reports the checks of the task's last pushed commit, waiting a while for them to finish. */
export const readTaskChecks =
  (deps: PublishTaskCodeDeps) =>
  (
    input: Caller & { readonly stop?: AbortSignal },
  ): Promise<Result<ChecksReport, PublishRefused>> =>
    asWorker(deps)(input, (work) => deps.publication.readChecks(work, input.stop));

/**
 * What became of a review thread the executor replied in: the server resolved it, left it open
 * (someone outside the list wrote in it; the watch sorts it), or could not resolve it.
 */
export type ThreadAfterReply = "resolved" | "left-open" | "resolve-failed";

export interface CommentReplied {
  readonly url: string;
  /** For a review thread only. */
  readonly thread?: ThreadAfterReply;
}

/**
 * Writes the executor's reply to a comment handed to it on its task's pull request (ADR 0008
 * decision 7): in the review thread, or as a conversation comment that links the review or comment
 * it answers. Only what was handed to this task can be replied to, so only its own pull request.
 * The answered comments and the reply are kept as handled, so they are not handed again. A thread
 * only the listed authors (and the server) wrote in is resolved after the reply: the work
 * repository's ruleset keeps an unresolved thread from being merged, and the reviewer can reopen it.
 */
export const replyToTaskComment =
  (deps: PublishTaskCodeDeps) =>
  (
    input: Caller & { readonly target: CommentTarget; readonly text: CommentReplyText },
  ): Promise<Result<CommentReplied, PublishRefused>> =>
    asWorker(deps)(input, async (work): Promise<Result<CommentReplied, PublishRefused>> => {
      const task = await deps.tasks.find(input.organizationId, input.taskId);
      if (task?.state !== "awaiting-pull-request") return err({ kind: "comment-not-found" });
      const item = await deps.handoffs.handedItem(
        input.organizationId,
        input.taskId,
        formatTarget(input.target),
      );
      if (item === undefined) return err({ kind: "comment-not-found" });
      const keys = keysOf(item);
      const marks = await deps.handoffs.commentMarks(input.organizationId, input.taskId);
      if (keys.every((key) => marks.handled.has(key))) return err({ kind: "already-replied" });
      const mark = (written: string) =>
        deps.handoffs.markHandled(
          input.organizationId,
          input.taskId,
          [...keys, written],
          deps.clock.now(),
        );
      if (item.target.kind !== "thread") {
        const answered = item.comments[0].url;
        const replied = await deps.publication.commentOnPullRequest(
          work,
          task.pullRequest,
          `> ${answered}\n\n${input.text}` as CommentReplyText,
        );
        if (!replied.ok) return replied;
        await mark(replied.value.key);
        return ok({ url: replied.value.url });
      }
      const threadId = item.target.id;
      const replied = await deps.publication.replyInThread(
        work,
        task.pullRequest,
        threadId,
        input.text,
      );
      if (!replied.ok) return replied;
      // Resolved before it is marked handled: the watch, reading at any moment in between, sees
      // either the listed comment still unhandled or the thread resolved, never an unresolved
      // thread with nothing left to answer (which it would name to the owner).
      const thread: ThreadAfterReply = resolvesAfterReply(
        replied.value.authors,
        deps.commentAuthors,
        replied.value.self,
      )
        ? (await deps.publication.resolveThread(work, threadId)).ok
          ? "resolved"
          : "resolve-failed"
        : "left-open";
      await mark(replied.value.key);
      return ok({ url: replied.value.url, thread });
    });
