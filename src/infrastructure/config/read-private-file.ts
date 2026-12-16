import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { err, ok, type Result } from "../../domain/result.js";

/** Upper bound for a key or a term list; far above what either needs. */
export const PRIVATE_FILE_MAX_BYTES = 1024 * 1024;

/**
 * Reads a file only the server may read: the GitHub App's private key and the business-term
 * list (ADR 0007). Agents run as other users in the same box, so a file that its group or others
 * can read would hand them the key or the list; such a file is refused, not read. So is a file an
 * agent's user owns (`agentOwned`): the owner reads it whatever the mode. The owner is not required
 * to be the server: a bind-mounted file keeps its host owner (NOTE: which uid the box sees for
 * it depends on the engine; not observed). A final symlink is not followed and a FIFO cannot
 * block. The error names the cause, never the content.
 */
export const readPrivateFile = async (
  path: string,
  agentOwned: (uid: number) => boolean = () => false,
): Promise<Result<string, string>> => {
  let handle;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (cause) {
    const code = cause instanceof Error && "code" in cause ? String(cause.code) : "unreadable";
    return err(code);
  }
  try {
    const info = await handle.stat();
    if (!info.isFile()) return err("not a regular file");
    if ((info.mode & 0o077) !== 0) return err("readable by other users (make it mode 600)");
    if (agentOwned(info.uid)) return err("owned by an agent's user");
    if (info.size > PRIVATE_FILE_MAX_BYTES) return err("too large");
    const bytes = Buffer.alloc(PRIVATE_FILE_MAX_BYTES + 1);
    let filled = 0;
    for (;;) {
      const { bytesRead } = await handle.read(bytes, filled, bytes.length - filled, null);
      if (bytesRead === 0) break;
      filled += bytesRead;
      if (filled > PRIVATE_FILE_MAX_BYTES) return err("too large");
    }
    return ok(bytes.subarray(0, filled).toString("utf8"));
  } catch (cause) {
    const code = cause instanceof Error && "code" in cause ? String(cause.code) : "unreadable";
    return err(code);
  } finally {
    await handle.close();
  }
};
