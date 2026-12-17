import { spawn } from "node:child_process";
import { chmod, chown, lstat, mkdir, readFile, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import type { AppConfig } from "../config/read-config.js";

export interface AgentUser {
  readonly uid: number;
  readonly home: string;
}
export interface AgentUserPool {
  acquire(): Promise<AgentUser>;
  release(uid: number): Promise<void>;
  /** Stops the user's processes and takes it out of the pool for good. */
  retire(uid: number): Promise<void>;
}
interface Options {
  readonly quarantine: (uid: number, cause: unknown) => void;
  readonly procRoot?: string;
  readonly spawnKill?: (uid: number) => Promise<void>;
  readonly setOwner?: typeof chown;
  readonly retryMs?: number;
}

const spawnKill = (uid: number): Promise<void> =>
  new Promise((resolve, reject) => {
    const child = spawn("sh", ["-c", "kill -s KILL -- -1"], {
      uid,
      gid: uid,
      env: { PATH: "/usr/bin:/bin" },
      stdio: "ignore",
      timeout: 1000,
    });
    child.once("error", reject);
    // A process may exit between the scan and the signal. Verify by scanning again.
    child.once("close", () => {
      resolve();
    });
  });

const hasLiveProcess = async (root: string, uid: number): Promise<boolean> => {
  for (const pid of await readdir(root)) {
    if (!/^\d+$/.test(pid)) continue;
    let status: string;
    try {
      status = await readFile(join(root, pid, "status"), "utf8");
    } catch (error) {
      if (
        error instanceof Error &&
        "code" in error &&
        (error.code === "ENOENT" || error.code === "ESRCH")
      )
        continue;
      throw error;
    }
    const state = /^State:[ \t]+(\S)/m.exec(status)?.[1];
    const ids = /^Uid:[ \t]+(\d+(?:[ \t]+\d+){3})$/m.exec(status)?.[1];
    if (!state || !ids) throw new Error("Malformed process status");
    if (state !== "Z" && ids.split(/\s+/).map(Number).includes(uid)) return true;
  }
  return false;
};

/**
 * Whether a uid is one of the agents' users. Their files are never trusted as private: the
 * startup check and the server's reads of its private files judge owners by this one range.
 */
export const ownedByAgentUser =
  ({ firstUid, count }: Pick<AppConfig["agentUsers"], "firstUid" | "count">) =>
  (uid: number): boolean =>
    uid >= firstUid && uid < firstUid + count;

export const agentUserPool = (
  { firstUid, count, homes }: AppConfig["agentUsers"],
  options: Options,
) => {
  if (
    !Number.isInteger(firstUid) ||
    firstUid <= 0 ||
    !Number.isInteger(count) ||
    count < 2 ||
    firstUid + count > 2 ** 31
  )
    throw new Error("Unsafe pool range");
  const kill = async (uid: number): Promise<void> => {
    if (!Number.isInteger(uid) || uid <= 0 || uid < firstUid || uid >= firstUid + count)
      throw new Error("Unsafe kill target");
    await (options.spawnKill ?? spawnKill)(uid);
  };
  const clean = async (uid: number): Promise<void> => {
    for (let attempt = 0; await hasLiveProcess(options.procRoot ?? "/proc", uid); attempt++) {
      if (attempt === 20) throw new Error("Agent processes remain");
      await kill(uid);
      await wait(options.retryMs ?? 50);
    }
  };
  const free: number[] = [];
  const leased = new Set<number>();
  let next = firstUid;
  let available = count;
  const queue: { resolve: (uid: number) => void; reject: (cause: Error) => void }[] = [];
  const dispatch = () => {
    while (queue.length) {
      if (available === 0) {
        for (const item of queue.splice(0)) item.reject(new Error("All agent users quarantined"));
        return;
      }
      const uid = free.shift() ?? (next < firstUid + count ? next++ : undefined);
      if (uid === undefined) return;
      queue.shift()?.resolve(uid);
    }
  };
  /** Users taken out of the pool: their processes may not have been stopped. */
  const quarantined = new Set<number>();
  const quarantine = (uid: number, error: unknown) => {
    quarantined.add(uid);
    available--;
    dispatch();
    options.quarantine(uid, error);
  };
  const acquire = async (): Promise<AgentUser> => {
    for (;;) {
      const uid = await new Promise<number>((resolve, reject) => {
        queue.push({ resolve, reject });
        dispatch();
      });
      try {
        await clean(uid);
        await mkdir(homes, { recursive: true, mode: 0o711 });
        const info = await lstat(homes);
        if (!info.isDirectory() || info.uid !== process.geteuid?.())
          throw new Error("Unsafe agent homes directory");
        await chmod(homes, 0o711);
        const home = join(homes, String(uid));
        await rm(home, { recursive: true, force: true });
        await mkdir(home, { mode: 0o700 });
        await chmod(home, 0o700);
        await (options.setOwner ?? chown)(home, uid, uid);
        leased.add(uid);
        return { uid, home };
      } catch (error) {
        quarantine(uid, error);
      }
    }
  };
  const release = async (uid: number): Promise<void> => {
    if (!leased.delete(uid)) throw new Error("Agent user is not leased");
    try {
      await clean(uid);
    } catch (error) {
      quarantine(uid, error);
      return;
    }
    free.push(uid);
    dispatch();
  };
  /** Stops a leased user's processes and never leases it again (it may still reach something). */
  const retire = async (uid: number): Promise<void> => {
    if (!leased.delete(uid)) throw new Error("Agent user is not leased");
    let cause: unknown = new Error("Agent user retired");
    try {
      await clean(uid);
    } catch (error) {
      cause = error;
    }
    quarantine(uid, cause);
  };
  /**
   * Whether a process of a past run of the user may still be running. Only a quarantined user
   * can have one: a released user's processes were all stopped before it went back to the pool,
   * and its later runs are other leases. Reads only `/proc/<pid>/status`, which root can read
   * without CAP_SYS_PTRACE (unlike another user's cwd or file descriptors).
   */
  const leftBehind = async (uid: number): Promise<boolean> =>
    quarantined.has(uid) && (await hasLiveProcess(options.procRoot ?? "/proc", uid));
  return { acquire, release, retire, kill, clean, leftBehind };
};
