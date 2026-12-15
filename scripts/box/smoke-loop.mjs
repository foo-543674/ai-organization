import { readFile } from "node:fs/promises";
import { env } from "node:process";
import { setTimeout as wait } from "node:timers/promises";

// This module arrives on stdin in /box. Load the runtime's own response validators.
const contract = "/app/dist/server/contract/work-board.js";
/** @typedef {typeof import("../../src/contract/work-board.js")} Contract */
/** @param {unknown} schema */
function hasParser(schema) {
  return (
    typeof schema === "object" &&
    schema !== null &&
    "parse" in schema &&
    typeof schema.parse === "function"
  );
}

/**
 * @param {unknown} value
 * @returns {value is Pick<Contract, "submitRequestResponse" | "workBoardResponse">}
 */
function hasResponses(value) {
  return (
    typeof value === "object" &&
    value !== null &&
    "submitRequestResponse" in value &&
    hasParser(value.submitRequestResponse) &&
    "workBoardResponse" in value &&
    hasParser(value.workBoardResponse)
  );
}

/** @type {unknown} */
const api = await import(contract);
if (!hasResponses(api)) throw new Error("Missing work board response validators");

const key = (await readFile("/box/data/owner.key", "utf8")).trim();
const base = `http://127.0.0.1:${env["PORT"] ?? "8787"}`;
const authorization = `Bearer ${key}`;
const signal = globalThis.AbortSignal.timeout(60_000);
const created = await globalThis.fetch(`${base}/api/requests`, {
  method: "POST",
  headers: { authorization, "content-type": "application/json" },
  body: JSON.stringify({ text: "smoke: box loop" }),
  signal,
});
if (created.status !== 201) throw new Error(`Request failed: ${String(created.status)}`);
const { taskId } = api.submitRequestResponse.parse(await created.json());

for (;;) {
  const board = await globalThis.fetch(`${base}/api/work-board`, {
    headers: { authorization },
    signal,
  });
  if (!board.ok) throw new Error(`Work board failed: ${String(board.status)}`);
  const { tasks } = api.workBoardResponse.parse(await board.json());
  const task = tasks.find(({ id }) => id === taskId);
  if (task?.state === "completed") {
    if (
      !task.claimedBy.startsWith("executor-") ||
      task.artifact !== `fake executor finished: ${taskId}`
    ) {
      throw new Error("Unexpected executor or artifact");
    }
    break;
  }
  await wait(500, undefined, { signal });
}
