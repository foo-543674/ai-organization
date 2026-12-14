import type { IncomingMessage } from "node:http";

export const BODY_LIMIT_BYTES = 64 * 1024;

export type BodyReadFailure = { readonly kind: "too-large" } | { readonly kind: "malformed-json" };

export type BodyRead =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly error: BodyReadFailure };

/** Reads a JSON request body, refusing bodies larger than the limit. */
export const readJsonBody = async (req: IncomingMessage): Promise<BodyRead> => {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > BODY_LIMIT_BYTES) return { ok: false, error: { kind: "too-large" } };
    chunks.push(chunk);
  }
  try {
    return { ok: true, value: JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown };
  } catch {
    return { ok: false, error: { kind: "malformed-json" } };
  }
};
