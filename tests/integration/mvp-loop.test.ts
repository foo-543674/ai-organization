import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { contextAdditionsResponse } from "../../src/contract/context-additions.js";
import { answeredEscalation, escalationsResponse } from "../../src/contract/escalations.js";
import { submitRequestResponse } from "../../src/contract/work-board.js";
import { agentSuite, baseUrl, fetchBoard, ownerFetch, waitFor, workDir } from "./agent-loop.js";

const post = (path: string, body: unknown) =>
  ownerFetch(`${baseUrl}/api/${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

const list = async () => {
  const response = await ownerFetch(`${baseUrl}/api/escalations`);
  return escalationsResponse.parse(await response.json()).escalations;
};

agentSuite("MVP loop", () => {
  it("uses a curated decision on the next request without escalating again", async () => {
    const text = "判断: 報告書の形式を決めて";
    const submit = async () => {
      const response = await post("requests", { text });
      expect(response.status).toBe(201);
      return submitRequestResponse.parse(await response.json()).taskId;
    };
    const first = await submit();
    const open = await waitFor(async () => {
      return (await list()).find((item) => item.taskId === first && item.state === "open");
    }, 20_000);
    expect(open.taskRequest).toBe(text);
    const answer = { judgment: "表形式にする", reason: "比較しやすいから" };
    const response = await post(`escalations/${open.id}/decision`, answer);
    expect(response.status).toBe(200);
    const answered = answeredEscalation.parse(await response.json());
    expect(answered).toMatchObject({ ...answer, id: open.id });

    // The executor that asked resumes the same task with the decision and completes it.
    const resumed = await waitFor(async () => {
      const task = (await fetchBoard()).find((item) => item.id === first);
      return task?.state === "completed" ? task : undefined;
    }, 20_000);
    expect(resumed).toMatchObject({
      claimedBy: open.raisedBy,
      artifact: `fake executor resumed with the owner's judgment: ${answer.judgment}`,
    });

    const additions = await waitFor(async () => {
      const result = await ownerFetch(`${baseUrl}/api/context-additions`);
      const { contextAdditions } = contextAdditionsResponse.parse(await result.json());
      const rows = contextAdditions.filter((row) => row.escalationId === open.id);
      return rows.length === 2 ? rows : undefined;
    }, 20_000);
    expect(additions).toMatchObject([
      { layer: "universal-way-of-thinking", placement: "awaiting-owner-review", owner: "owner" },
      { layer: "purpose-context", placement: "applied", owner: "organization" },
    ]);
    const org = await readFile(join(workDir, "organization", "purpose-context.md"), "utf8");
    expect(org).toContain(`- 依頼: ${text}\n`);
    expect(org).toContain(answer.reason);
    const owner = await readFile(join(workDir, "owner", "universal-way-of-thinking.md"), "utf8");
    const review = additions.find((row) => row.placement === "awaiting-owner-review");
    expect(owner).toBe(review?.appended);
    expect(owner).not.toContain(open.id);
    expect(owner).not.toContain(text);
    expect(owner).not.toContain(answer.reason);

    const second = await submit();
    expect(second).not.toBe(first);
    const completed = await waitFor(async () => {
      const task = (await fetchBoard()).find((item) => item.id === second);
      return task?.state === "completed" ? task : undefined;
    }, 20_000);
    expect(completed.artifact).toMatch(/^fake executor decided from context without escalating/);
    expect(await list()).toMatchObject([{ id: open.id, taskId: first, state: "answered" }]);
  }, 70_000);

  it("stops a task whose executor ended without a result or a question, showing its output", async () => {
    const response = await post("requests", { text: "silent-probe: 何もせずに終わる" });
    expect(response.status).toBe(201);
    const taskId = submitRequestResponse.parse(await response.json()).taskId;
    const abandoned = await waitFor(async () => {
      const task = (await fetchBoard()).find((item) => item.id === taskId);
      return task?.state === "abandoned" ? task : undefined;
    }, 20_000);
    expect(abandoned).toMatchObject({
      runEnding: "ended-without-result",
      outputTail: "test executor stopped without reporting",
    });
  }, 30_000);
});
