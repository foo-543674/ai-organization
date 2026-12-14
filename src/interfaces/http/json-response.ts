import type { ServerResponse } from "node:http";
import type { ErrorCode, ErrorResponse } from "../../contract/work-board.js";

export const sendJson = (res: ServerResponse, status: number, body: unknown): void => {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
    "cache-control": "no-store",
  });
  res.end(payload);
};

export const sendError = (
  res: ServerResponse,
  status: number,
  code: ErrorCode,
  message: string,
): void => {
  const body: ErrorResponse = { error: { code, message } };
  sendJson(res, status, body);
};
