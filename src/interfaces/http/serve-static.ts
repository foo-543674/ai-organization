import { readFile, stat } from "node:fs/promises";
import type { ServerResponse } from "node:http";
import { extname, resolve, sep } from "node:path";
import { sendError } from "./json-response.js";

const CONTENT_TYPES: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8",
  ".ico": "image/x-icon",
};

const isFile = async (path: string): Promise<boolean> => {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
};

/** Resolves a URL path inside the web root, or undefined when it would escape the root. */
export const resolveInsideRoot = (webRoot: string, urlPath: string): string | undefined => {
  const root = resolve(webRoot);
  let decoded: string;
  try {
    decoded = decodeURIComponent(urlPath);
  } catch {
    return undefined;
  }
  if (decoded.includes("\0")) return undefined;
  const target = resolve(root, `.${decoded}`);
  return target === root || target.startsWith(root + sep) ? target : undefined;
};

/** Serves the built web app. Unknown paths fall back to index.html (single page app). */
export const serveStatic = async (
  res: ServerResponse,
  webRoot: string,
  urlPath: string,
): Promise<void> => {
  const target = resolveInsideRoot(webRoot, urlPath);
  if (target === undefined) {
    sendError(res, 404, "not-found", "Not found");
    return;
  }
  const file = (await isFile(target)) ? target : resolve(webRoot, "index.html");
  if (!(await isFile(file))) {
    sendError(res, 404, "not-found", "Not found");
    return;
  }
  const body = await readFile(file);
  res.writeHead(200, {
    "content-type": CONTENT_TYPES[extname(file)] ?? "application/octet-stream",
    "content-length": body.length,
  });
  res.end(body);
};
