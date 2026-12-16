import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { escalationsResponse } from "../../src/contract/escalations.js";
import { submitRequestResponse, type WorkBoardTask } from "../../src/contract/work-board.js";
import {
  agentSuite,
  baseUrl,
  cliPath,
  fetchBoard,
  ownerFetch,
  rendezvous,
  run,
  socketPath,
  waitFor,
} from "./agent-loop.js";

agentSuite("agent loop through real processes", () => {
  it("escalates a full-length multiline request and records the decision", async () => {
    const text = "比較して\n判断: A or B".padEnd(4000, "x");
    const headers = { "content-type": "application/json" };
    const created = await ownerFetch(`${baseUrl}/api/requests`, {
      method: "POST",
      headers,
      body: JSON.stringify({ text }),
    });
    const { taskId } = (await created.json()) as { taskId: string };
    const find = async () => {
      const response = await ownerFetch(`${baseUrl}/api/escalations`);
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
    const response = await ownerFetch(`${baseUrl}/api/escalations/${open.id}/decision`, {
      method: "POST",
      headers,
      body: JSON.stringify(answer),
    });
    expect(response.status).toBe(200);
    expect(await find()).toMatchObject({ ...answer, state: "answered" });
    const resumed = await waitFor(async () => {
      const task = (await fetchBoard()).find((t) => t.id === taskId);
      return task?.state === "completed" ? task : undefined;
    }, 20_000);
    expect(resumed).toMatchObject({
      claimedBy: open.raisedBy,
      artifact: `fake executor resumed with the owner's judgment: ${answer.judgment}`,
    });
  }, 60_000);

  let completed: Extract<WorkBoardTask, { state: "completed" }>;

  it("completes a request: the dispatcher starts the executor, which claims and reports via the CLI", async () => {
    const created = await ownerFetch(`${baseUrl}/api/requests`, {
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
  }, 60_000);

  it("refuses, with exit code 1, a second agent claiming the completed task through the CLI", async () => {
    const created = await ownerFetch(`${baseUrl}/api/requests`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "identity-probe" }),
    });
    const { taskId } = submitRequestResponse.parse(await created.json());
    const uid = await waitFor(async () => {
      const line = await readFile(join(rendezvous, taskId), "utf8");
      return line.includes(taskId) ? Number(line.split(" ")[0]) : undefined;
    }, 20_000);
    expect(uid).toBeGreaterThanOrEqual(61000);
    expect(uid).toBeLessThanOrEqual(61003);
    const result = await run(
      cliPath,
      ["claim", "--task", completed.id],
      { PATH: process.env["PATH"], AIORG_API_SOCKET: socketPath },
      uid,
    );
    expect(result.code).toBe(1);
    expect(result.output).toContain("forbidden");
  }, 60_000);
});
