import { describe, expect, it } from "vitest";
import { escalationsResponse } from "../../src/contract/escalations.js";
import type { WorkBoardTask } from "../../src/contract/work-board.js";
import { baseUrl, cliPath, fetchBoard, run, waitFor } from "./agent-loop.js";

describe("agent loop through real processes", () => {
  it("escalates a full-length multiline request and records the decision", async () => {
    const text = "比較して\n判断: A or B".padEnd(4000, "x");
    const headers = { "content-type": "application/json" };
    const created = await fetch(`${baseUrl}/api/requests`, {
      method: "POST",
      headers,
      body: JSON.stringify({ text }),
    });
    const { taskId } = (await created.json()) as { taskId: string };
    const find = async () => {
      const response = await fetch(`${baseUrl}/api/escalations`);
      const { escalations } = escalationsResponse.parse(await response.json());
      return escalations.find((item) => item.taskId === taskId);
    };
    const open = await waitFor(find, 20_000);
    expect(open).toMatchObject({
      state: "open",
      taskRequest: text,
      question: "この依頼をどう進めるかの判断 (仮の遂行役)",
    });
    const answer = { judgment: "A", reason: "fast" };
    const response = await fetch(`${baseUrl}/api/escalations/${open.id}/decision`, {
      method: "POST",
      headers,
      body: JSON.stringify(answer),
    });
    expect(response.status).toBe(200);
    expect(await find()).toMatchObject({ ...answer, state: "answered" });
    expect((await fetchBoard()).find((t) => t.id === taskId)?.state).toBe("claimed");
  });

  let completed: Extract<WorkBoardTask, { state: "completed" }>;

  it("completes a request: the dispatcher starts the executor, which claims and reports via the CLI", async () => {
    const created = await fetch(`${baseUrl}/api/requests`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "資料を集めて" }),
    });
    expect(created.status).toBe(201);
    const { taskId } = (await created.json()) as { taskId: string };

    completed = await waitFor(async () => {
      const task = (await fetchBoard()).find((t) => t.id === taskId);
      return task?.state === "completed" ? task : undefined;
    }, 20_000);
    expect(completed.claimedBy).toMatch(/^executor-[0-9a-f]{8}$/);
    expect(completed.artifact).toBe(`fake executor finished: ${taskId}`);
  });

  it("refuses, with exit code 1, a second agent claiming the completed task through the CLI", async () => {
    const result = await run(cliPath, ["claim"], {
      PATH: process.env["PATH"],
      AIORG_API_URL: baseUrl,
      AIORG_TASK_ID: completed.id,
      AIORG_AGENT_ID: "executor-other",
    });
    expect(result.code).toBe(1);
    expect(result.output).toContain("already-claimed");
  });
});
