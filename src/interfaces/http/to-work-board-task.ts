import type { WorkBoardTask } from "../../contract/work-board.js";
import { unreachable } from "../../domain/result.js";
import type { Task } from "../../domain/task.js";

export const toWorkBoardTask = (task: Task): WorkBoardTask => {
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
