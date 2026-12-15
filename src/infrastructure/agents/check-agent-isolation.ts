import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { dirname } from "node:path";
import { err, ok, type Result } from "../../domain/result.js";
import type { AppConfig } from "../config/read-config.js";
import { agentUserPool } from "./agent-user-pool.js";

interface Paths {
  readonly dbPath: string;
  readonly keyFile: string;
  readonly contexts: readonly string[];
}

interface Step {
  readonly name: string;
  readonly passed: boolean;
  readonly detail: string;
}

interface Outcome {
  readonly code: number;
  readonly output: string;
  readonly denied: boolean;
}

type Runner = (command: string, args: readonly string[]) => Promise<Outcome>;

const environment = { PATH: "/usr/bin:/bin", LC_ALL: "C" };

export const runAs = (uid: number): Runner => {
  return (command, args) =>
    new Promise<Outcome>((resolve) => {
      execFile(
        command,
        args,
        { uid, gid: uid, env: environment, timeout: 3000, encoding: "utf8" },
        (error, output, stderr) => {
          const code = error === null ? 0 : error.code;
          const denied = /(?:Permission denied|Operation not permitted)\s*$/.test(stderr);
          resolve({ code: typeof code === "number" ? code : -1, output, denied });
        },
      );
    }).catch(() => ({ code: -1, output: "", denied: false }));
};

// Never include command output in the report, even when the isolation boundary failed.
export const probeAccess = async (
  paths: Paths,
  pid: number,
  serverPids: readonly number[],
  secret: string,
  run: Runner,
): Promise<Step[]> => {
  const steps: Step[] = [];
  const deny = async (name: string, command: string, args: string[]) => {
    const { code, output, denied } = await run(command, args);
    const failed = code === 1 || (command === "ls" && code === 2);
    const passed = failed && denied && output.length === 0;
    const detail = output.includes(secret) ? "probe value exposed" : "expected access denial";
    steps.push({ name, passed, detail: passed ? "denied" : detail });
  };
  const read = (name: string, path: string) => deny(name, "sh", ["-c", 'cat -- "$1"', "sh", path]);
  await read("agent environment", `/proc/${String(pid)}/environ`);
  await deny("agent signal", "sh", ["-c", 'kill -0 "$1"', "sh", String(pid)]);
  for (const serverPid of serverPids) {
    await read("server environment", `/proc/${String(serverPid)}/environ`);
  }
  await read("owner key", paths.keyFile);
  await read("database", paths.dbPath);
  await deny("database directory", "ls", ["--", dirname(paths.dbPath)]);
  for (const context of paths.contexts) {
    const { code } = await run("ls", ["--", context]);
    steps.push({ name: "context", passed: code === 0, detail: `ls exit ${String(code)}` });
  }
  return steps;
};

type Report = readonly Step[];

/**
 * Stops the probe through the pool's kill path (kill -1 as the agent user), so the check also
 * proves that leftovers of a reused user can be stopped. Passes only when the probe died of it.
 */
const stopProbe = async (child: ChildProcess, clean: () => Promise<void>): Promise<Step> => {
  try {
    await clean();
    if (child.signalCode === null && child.exitCode === null) {
      await once(child, "exit", { signal: AbortSignal.timeout(1000) });
    }
  } catch {
    // Judged below from how the probe ended.
  }
  if (child.signalCode === "SIGKILL") {
    return { name: "cleanup", passed: true, detail: "no live processes" };
  }
  child.kill("SIGKILL");
  return { name: "cleanup", passed: false, detail: "could not verify cleanup" };
};

export const checkAgentIsolation = async (
  users: AppConfig["agentUsers"],
  paths: Paths,
): Promise<Result<Report, Report>> => {
  const steps: Step[] = [];
  const root = process.geteuid?.() === 0;
  steps.push({ name: "root", passed: root, detail: "requires effective uid 0" });
  if (!root) return err(steps);

  const uid = users.firstUid;
  const pool = agentUserPool(users, { quarantine: () => undefined });
  for (const target of [uid, uid + 1]) {
    const { code, output } = await runAs(target)("id", ["-u"]);
    const passed = code === 0 && output.trim() === String(target);
    steps.push({ name: "setuid", passed, detail: `expected uid ${String(target)}` });
    if (!passed) return err(steps);
  }

  const secret = randomBytes(32).toString("hex");
  const child = spawn("sleep", ["60"], {
    uid,
    gid: uid,
    env: { ...environment, AIORG_ISOLATION_PROBE: secret },
    stdio: "ignore",
  });
  try {
    await once(child, "spawn");
    if (child.pid === undefined) throw new Error("Missing probe pid");
    const serverPids = [...new Set([process.pid, 1])];
    steps.push(...(await probeAccess(paths, child.pid, serverPids, secret, runAs(uid + 1))));
    const alive = child.exitCode === null && child.signalCode === null;
    steps.push({ name: "probe", passed: alive, detail: "must survive all access checks" });
  } catch {
    steps.push({ name: "probe", passed: false, detail: "could not run isolation probe" });
  } finally {
    steps.push(await stopProbe(child, () => pool.clean(uid)));
  }
  return steps.every((step) => step.passed) ? ok(steps) : err(steps);
};
