import type { Clock } from "../domain/clock.js";
import { parseEscalationQuestion } from "../domain/escalation-question.js";
import type { OrganizationId } from "../domain/ids.js";
import {
  loginsToCheck,
  sortDiscussion,
  type ListedAuthor,
  type ThreadRef,
  type WriteAccess,
} from "../domain/pull-request-discussion.js";
import {
  asksOwner,
  causeKeyOf,
  CHECK_NAME_SHOWN_MAX,
  CHECK_NAMES_SHOWN_MAX,
  commentKeysOf,
  decideWatchStep,
  PULL_REQUEST_FIX_ATTEMPTS_MAX,
  type DiscussionFindings,
  type ExecutorBlocker,
  type PullRequestBlocker,
  type UnresolvedThreads,
} from "../domain/pull-request-watch.js";
import {
  settlePullRequest,
  type AwaitingPullRequestTask,
  type CompletedTask,
} from "../domain/task.js";
import type { EscalationIdIssuer, EscalationRepository } from "./escalation-repository.js";
import type { EventIdIssuer } from "./event-log.js";
import type { OwnerWording } from "./owner-wording.js";
import type {
  DismissedThread,
  PullRequestHandoff,
  PullRequestHandoffIdIssuer,
  PullRequestHandoffRepository,
} from "./pull-request-handoff-repository.js";
import type { PullRequestReading, ThreadResolution } from "./pull-request-reading.js";
import type { TaskRepository } from "./task-repository.js";

export interface WatchPullRequestsDeps {
  readonly organizationId: OrganizationId;
  readonly tasks: TaskRepository;
  readonly escalations: EscalationRepository;
  readonly handoffs: PullRequestHandoffRepository;
  readonly pullRequests: PullRequestReading;
  /** Resolves the threads of authors outside the list who may not write (ADR 0008 decision 7). */
  readonly threads: ThreadResolution;
  /** The authors whose comments go to the executor (the owner and the reviewers the owner chose). */
  readonly commentAuthors: readonly ListedAuthor[];
  readonly handoffIds: PullRequestHandoffIdIssuer;
  readonly eventIds: EventIdIssuer;
  readonly escalationIds: EscalationIdIssuer;
  readonly clock: Clock;
  readonly ownerWording: OwnerWording;
  /** With the threads the server resolved unread on its pull request, for the owner only. */
  readonly reportSettled: (task: CompletedTask, dismissed: readonly DismissedThread[]) => void;
  readonly reportHandedOff: (handoff: PullRequestHandoff) => void;
  readonly reportEscalated: (handoff: PullRequestHandoff) => void;
  /** A pull request that could not be read this time; the next step reads it again. */
  readonly reportUnread: (task: AwaitingPullRequestTask, reason: string) => void;
  /** A thread the server resolved unread (its link and authors, never its text). */
  readonly reportDismissed: (task: AwaitingPullRequestTask, thread: ThreadRef) => void;
}

/** One line of the question whatever it holds (names and links come from GitHub). */
const oneLine = (text: string, max: number): string => text.replace(/\p{Cc}+/gu, " ").slice(0, max);

/**
 * The characters a list in a question may take in all, so that the question stays well within
 * ESCALATION_QUESTION_MAX_LENGTH with its other lines (task, links of the pull request, guidance).
 */
export const QUESTION_LIST_CHARS_MAX = 2400;

/**
 * At most CHECK_NAMES_SHOWN_MAX lines of a list, each cut, together at most
 * QUESTION_LIST_CHARS_MAX characters, and how many more there are.
 */
const bounded = (wording: OwnerWording, lines: readonly string[]): readonly string[] => {
  const shown: string[] = [];
  let used = 0;
  for (const line of lines.slice(0, CHECK_NAMES_SHOWN_MAX)) {
    const item = `- ${oneLine(line, CHECK_NAME_SHOWN_MAX * 3)}`;
    if (used + item.length + 1 > QUESTION_LIST_CHARS_MAX) break;
    shown.push(item);
    used += item.length + 1;
  }
  const rest = lines.length - shown.length;
  if (rest <= 0) return shown;
  return [...shown, wording === "ja" ? `- ほか ${String(rest)} 件` : `- ${String(rest)} more`];
};

const causeLines = (wording: OwnerWording, blocker: ExecutorBlocker): readonly string[] => {
  switch (blocker.kind) {
    case "merge-conflict":
      return wording === "ja"
        ? ["原因: PR が base のブランチと衝突しています。"]
        : ["Cause: the pull request conflicts with its base branch."];
    case "checks-failed":
      return [
        wording === "ja"
          ? "通っていない検査 (check run の名前):"
          : "Checks that do not pass (check run names):",
        ...bounded(
          wording,
          blocker.checks.map((name) => oneLine(name, CHECK_NAME_SHOWN_MAX)),
        ),
      ];
    case "review-comments":
      // Links only: the text is for the executor, and the owner opens the links.
      return [
        wording === "ja"
          ? "遂行役が返信していない、一覧の書き手のコメント:"
          : "Comments of the listed authors the executor did not reply to:",
        ...bounded(
          wording,
          blocker.items.map((item) => item.comments.at(-1)?.url ?? ""),
        ),
      ];
  }
};

/**
 * The owner's question when the executor could not fix the same cause often enough, in the
 * owner's wording (ADR 0008 decisions 6 and 8). Check names and links come from GitHub, so at most
 * CHECK_NAMES_SHOWN_MAX of them, each cut, keep it short.
 */
export const fixAttemptsQuestion = (
  wording: OwnerWording,
  task: AwaitingPullRequestTask,
  blocker: ExecutorBlocker,
): string => {
  const times = String(PULL_REQUEST_FIX_ATTEMPTS_MAX);
  const number = String(task.pullRequest.number);
  const cause = causeLines(wording, blocker);
  const lines =
    wording === "ja"
      ? [
          `遂行役が、Task の PR を同じ原因で ${times} 回直せませんでした。どう進めるかを決めてください。`,
          `Task: ${task.id}`,
          `PR: #${number} ${task.pullRequest.url}`,
          ...cause,
          "答えると、同じ遂行役が答えに従って続けます (ADR 0008)。PR を閉じれば、Task はそこで終わります。",
        ]
      : [
          `The executor could not fix the task's pull request for the same cause ${times} times. Please decide how to go on.`,
          `Task: ${task.id}`,
          `Pull request: #${number} ${task.pullRequest.url}`,
          ...cause,
          "When you answer, the same executor goes on with your answer (ADR 0008). Closing the pull request ends the task.",
        ];
  return lines.join("\n");
};

/**
 * The owner's question when review threads nobody of the organization answers keep the pull
 * request open (ADR 0008 decision 7): links and authors only, never what they wrote. The executor
 * was not given them.
 */
export const unresolvedThreadsQuestion = (
  wording: OwnerWording,
  task: AwaitingPullRequestTask,
  blocker: UnresolvedThreads,
): string => {
  const number = String(task.pullRequest.number);
  const threads = bounded(
    wording,
    blocker.threads.map((thread) =>
      thread.authors.length === 0 ? thread.url : `${thread.url} (${thread.authors.join(", ")})`,
    ),
  );
  const lines =
    wording === "ja"
      ? [
          "Task の PR に未解決のレビューのスレッドがあり、マージが止まっている見込みです。どう進めるかを決めてください。",
          `Task: ${task.id}`,
          `PR: #${number} ${task.pullRequest.url}`,
          "スレッド (書き手は、コメントの書き手の一覧に無い人。中身は遂行役に渡していません。遂行役が返信した後も未解決のものを含みます):",
          ...threads,
          "スレッドは閉じずに残しています。答えると、同じ遂行役が答えに従って続けます (ADR 0008)。PR を閉じれば、Task はそこで終わります。",
        ]
      : [
          "The task's pull request has unresolved review threads, which likely keep it from being merged. Please decide how to go on.",
          `Task: ${task.id}`,
          `Pull request: #${number} ${task.pullRequest.url}`,
          "Threads (by authors outside the comment author list; their text was not given to the executor; threads still unresolved after the executor's reply are included):",
          ...threads,
          "The threads are left open. When you answer, the same executor goes on with your answer (ADR 0008). Closing the pull request ends the task.",
        ];
  return lines.join("\n");
};

/**
 * At start-up no agent run outlives the server, so no hand-off of a pull request is still being
 * worked on (ADR 0008 decision 4): marks them all ended, so the watch may hand the same
 * observation back and finish the tasks.
 */
export const endHandoffsOfStoppedRuns = async (
  deps: Pick<WatchPullRequestsDeps, "organizationId" | "tasks" | "handoffs" | "clock">,
): Promise<void> => {
  const now = deps.clock.now();
  for (const task of await deps.tasks.list(deps.organizationId)) {
    if (task.state === "awaiting-pull-request")
      await deps.handoffs.markRunEnded(deps.organizationId, task.id, now, now);
  }
};

/**
 * One step of the server's watch of the tasks awaiting their pull requests (ADR 0008): the state
 * trigger of docs/design/architecture.md. Deterministic (no LLM). A merged or closed pull request
 * finishes its task; a newly blocked one is handed back to the task's executor through a
 * `pull-request-blocked` event, or put to the owner once the same cause came back too often.
 */
export const watchPullRequests = (deps: WatchPullRequestsDeps) => {
  const escalate = async (
    task: AwaitingPullRequestTask,
    handoff: PullRequestHandoff,
    questionText: string,
  ): Promise<void> => {
    const question = parseEscalationQuestion(questionText);
    if (!question.ok) {
      // Not expected (the lists are bounded), but one task must not stop the watch of the others.
      deps.reportUnread(task, "the server's question to the owner does not fit; nothing was asked");
      return;
    }
    const escalationId = deps.escalationIds.issue();
    const escalated = { ...handoff, escalationId };
    const recorded = await deps.handoffs.recordEscalation(
      escalated,
      {
        id: escalationId,
        organizationId: task.organizationId,
        taskId: task.id,
        // The executor's question in effect: the owner's answer resumes it (ADR 0005).
        raisedBy: task.claimedBy,
        question: question.value,
        raisedAt: handoff.handedAt,
        state: "open",
      },
      {
        id: deps.eventIds.issue(),
        recordedBy: { kind: "server" },
        kind: "escalation-raised",
        organizationId: task.organizationId,
        taskId: task.id,
        escalationId,
        occurredAt: handoff.handedAt,
      },
    );
    if (recorded.ok) deps.reportEscalated(escalated);
  };

  const handoffOf = (
    task: AwaitingPullRequestTask,
    blocker: PullRequestBlocker,
    head: string,
  ): PullRequestHandoff => ({
    id: deps.handoffIds.issue(),
    organizationId: task.organizationId,
    taskId: task.id,
    blocker,
    head,
    handedAt: deps.clock.now(),
  });

  const handBack = async (
    task: AwaitingPullRequestTask,
    blocker: ExecutorBlocker,
    head: string,
    latestDecision: Date | undefined,
  ): Promise<void> => {
    const handedBack = await deps.handoffs.countHandedOff(
      task.organizationId,
      task.id,
      causeKeyOf(blocker),
      latestDecision,
    );
    const handoff = handoffOf(task, blocker, head);
    if (asksOwner(handedBack)) {
      await escalate(task, handoff, fixAttemptsQuestion(deps.ownerWording, task, blocker));
      return;
    }
    const handed = await deps.handoffs.recordHandOff(handoff, {
      id: deps.eventIds.issue(),
      recordedBy: { kind: "server" },
      kind: "pull-request-blocked",
      organizationId: task.organizationId,
      taskId: task.id,
      handoffId: handoff.id,
      occurredAt: handoff.handedAt,
    });
    if (handed.ok) deps.reportHandedOff(handoff);
  };

  /**
   * Sorts the pull request's comments by who wrote them (ADR 0008 decision 7), resolves unread the
   * threads of outsiders who may not write, and answers what is left for the executor and the
   * owner. Undefined when the comments could not be read (the checks are still looked at).
   */
  const readComments = async (
    task: AwaitingPullRequestTask,
  ): Promise<DiscussionFindings | undefined> => {
    // The marks are read before GitHub: a reply marks its comments only after resolving the
    // thread, so a thread marked here is already resolved in what GitHub answers next.
    const marks = await deps.handoffs.commentMarks(task.organizationId, task.id);
    const read = await deps.pullRequests.readDiscussion(task.pullRequest);
    if (!read.ok) {
      deps.reportUnread(task, read.error);
      return undefined;
    }
    const sorting = { listed: deps.commentAuthors, handled: marks.handled };
    const access = new Map<string, WriteAccess>();
    for (const login of loginsToCheck(read.value, sorting)) {
      const answered = await deps.pullRequests.writeAccessOf(login);
      if (!answered.ok) deps.reportUnread(task, answered.error);
      access.set(login, answered.ok ? answered.value : "unknown");
    }
    const sorted = sortDiscussion(read.value, { ...sorting, access });
    for (const thread of sorted.dismiss) {
      const resolved = await deps.threads.resolve(thread.id);
      if (!resolved.ok) {
        deps.reportUnread(task, resolved.error);
        continue;
      }
      await deps.handoffs.recordDismissed(task.organizationId, task.id, {
        thread,
        resolvedAt: deps.clock.now(),
      });
      deps.reportDismissed(task, thread);
    }
    return {
      forward: sorted.forward,
      ownerThreads: sorted.ownerThreads.filter((thread) => !marks.asked.has(thread.askedKey)),
    };
  };

  const watchTask = async (task: AwaitingPullRequestTask): Promise<void> => {
    const observed = await deps.pullRequests.observe(task.id, task.pullRequest);
    if (!observed.ok) {
      deps.reportUnread(task, observed.error);
      return;
    }
    const discussion = observed.value.state === "open" ? await readComments(task) : undefined;
    const asked = (await deps.escalations.list(task.organizationId)).filter(
      (escalation) => escalation.taskId === task.id,
    );
    const last = await deps.handoffs.latestOf(task.organizationId, task.id);
    const step = decideWatchStep({
      observation: observed.value,
      last:
        last === undefined
          ? undefined
          : {
              causeKey: causeKeyOf(last.blocker),
              head: last.head,
              toExecutor: last.escalationId === undefined,
              runEnded: last.runEndedAt !== undefined,
              ...(last.blocker.kind === "review-comments"
                ? { commentKeys: commentKeysOf(last.blocker.items) }
                : {}),
            },
      awaitsDecision: asked.some((escalation) => escalation.state === "open"),
      ...(discussion === undefined ? {} : { discussion }),
    });
    switch (step.kind) {
      case "none":
        return;
      case "settle": {
        const settled = settlePullRequest(task, step.outcome, deps.clock.now());
        if (!settled.ok) return;
        const recorded = await deps.tasks.recordSettlement(settled.value);
        if (recorded.ok)
          deps.reportSettled(
            recorded.value,
            await deps.handoffs.dismissedOf(task.organizationId, task.id),
          );
        return;
      }
      case "ask-owner":
        await escalate(
          task,
          handoffOf(task, step.blocker, step.head),
          unresolvedThreadsQuestion(deps.ownerWording, task, step.blocker),
        );
        return;
      case "blocked": {
        const latestDecision = asked.reduce<Date | undefined>((latest, escalation) => {
          if (escalation.state !== "answered") return latest;
          const at = escalation.decision.decidedAt;
          return latest === undefined || at > latest ? at : latest;
        }, undefined);
        await handBack(task, step.blocker, step.head, latestDecision);
        return;
      }
    }
  };

  return async (): Promise<void> => {
    const tasks = await deps.tasks.list(deps.organizationId);
    for (const task of tasks) {
      if (task.state === "awaiting-pull-request") await watchTask(task);
    }
  };
};
