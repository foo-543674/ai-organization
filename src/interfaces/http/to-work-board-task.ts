import type { PullRequestHandoff } from "../../application/pull-request-handoff-repository.js";
import type { WorkBoardTask } from "../../contract/work-board.js";
import { unreachable } from "../../domain/result.js";
import type { Task } from "../../domain/task.js";

export const toWorkBoardTask = (task: Task, lastHandoff?: PullRequestHandoff): WorkBoardTask => {
  switch (task.state) {
    case "unclaimed":
      return {
        id: task.id,
        request: task.request,
        state: "unclaimed",
        createdAt: task.createdAt.toISOString(),
      };
    case "claimed":
      return {
        id: task.id,
        request: task.request,
        state: "claimed",
        claimedBy: task.claimedBy,
        createdAt: task.createdAt.toISOString(),
        claimedAt: task.claimedAt.toISOString(),
      };
    case "awaiting-pull-request":
      return {
        id: task.id,
        request: task.request,
        state: "awaiting-pull-request",
        claimedBy: task.claimedBy,
        createdAt: task.createdAt.toISOString(),
        claimedAt: task.claimedAt.toISOString(),
        reportedAt: task.reportedAt.toISOString(),
        artifact: task.artifact,
        pullRequest: { number: task.pullRequest.number, url: task.pullRequest.url },
        ...(lastHandoff === undefined
          ? {}
          : {
              blocker: {
                cause: lastHandoff.blocker.kind,
                checks:
                  lastHandoff.blocker.kind === "checks-failed"
                    ? [...lastHandoff.blocker.checks]
                    : [],
                handedAt: lastHandoff.handedAt.toISOString(),
                askedOwner: lastHandoff.escalationId !== undefined,
              },
            }),
      };
    case "completed":
      return {
        id: task.id,
        request: task.request,
        state: "completed",
        claimedBy: task.claimedBy,
        createdAt: task.createdAt.toISOString(),
        claimedAt: task.claimedAt.toISOString(),
        completedAt: task.completedAt.toISOString(),
        artifact: task.artifact,
        ...(task.pullRequest === undefined ? {} : { pullRequest: { ...task.pullRequest } }),
      };
    case "abandoned":
      return {
        id: task.id,
        request: task.request,
        state: "abandoned",
        claimedBy: task.claimedBy,
        createdAt: task.createdAt.toISOString(),
        claimedAt: task.claimedAt.toISOString(),
        abandonedAt: task.abandonedAt.toISOString(),
        runEnding: task.runEnding,
        outputTail: task.outputTail,
      };
    default:
      return unreachable(task);
  }
};
