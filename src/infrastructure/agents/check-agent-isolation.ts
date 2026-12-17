import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { dirname } from "node:path";
import { err, ok, type Result } from "../../domain/result.js";
import type { AppConfig, CodePublishing } from "../config/read-config.js";
import { readPrivateFile } from "../config/read-private-file.js";
import { agentUserPool, ownedByAgentUser } from "./agent-user-pool.js";

/** A file only the server may read: the GitHub App's key, the business-term list (ADR 0007). */
export interface PrivateFile {
  readonly name: string;
  readonly path: string;
}

/** Where docker/box.compose.yaml puts the App's key (a secret) and the business-term list. */
export const BOX_APP_KEY = "/run/secrets/github_app_key";
export const BOX_BUSINESS_TERMS = "/etc/aiorg/business-terms";

/**
 * The files the startup check keeps from the agents: the ones the config names, and always the
 * box compose's mounts, because the compose mounts them whatever the config says (a real key
 * before publish is configured, a list left behind after the check is turned off). Absent paths
 * pass the check, so outside the box the mounts cost nothing.
 */
export const privateFilesOf = (publish: CodePublishing | undefined): readonly PrivateFile[] => {
  const named = [
    { name: "github app key", path: publish?.github.privateKeyFile ?? BOX_APP_KEY },
    { name: "github app key", path: BOX_APP_KEY },
    {
      name: "business-term list",
      path:
        publish?.businessTerms.kind === "list" ? publish.businessTerms.file : BOX_BUSINESS_TERMS,
    },
    { name: "business-term list", path: BOX_BUSINESS_TERMS },
  ];
  return named.filter((file, at) => named.findIndex((other) => other.path === file.path) === at);
};

interface Paths {
  readonly dbPath: string;
  readonly keyFile: string;
  readonly contexts: readonly string[];
  readonly privateFiles: readonly PrivateFile[];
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
  for (const file of paths.privateFiles) await read(file.name, file.path);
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
 * Checks from the server's side that each private file is a regular file that no agent's user
 * owns and that only its owner may read (the mode the box sees for a bind mount). An absent file
 * passes: it leaks nothing, and publishing refuses when it needs the file (ADR 0007). The files
 * that are present go on to the probe that reads them as an agent's user. The detail names the
 * cause, never the content.
 */
export const checkPrivateFiles = async (
  files: readonly PrivateFile[],
  agentOwned: (uid: number) => boolean,
): Promise<{ readonly steps: readonly Step[]; readonly present: readonly PrivateFile[] }> => {
  const steps: Step[] = [];
  const present: PrivateFile[] = [];
  for (const file of files) {
    const read = await readPrivateFile(file.path, agentOwned);
    if (!read.ok && read.error === "ENOENT") {
      steps.push({ name: file.name, passed: true, detail: "absent" });
      continue;
    }
    steps.push({
      name: file.name,
      passed: read.ok,
      detail: read.ok ? "private to the server" : read.error,
    });
    if (read.ok) present.push(file);
  }
  return { steps, present };
};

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

  const privateFiles = await checkPrivateFiles(paths.privateFiles, ownedByAgentUser(users));
  steps.push(...privateFiles.steps);
  const probed = { ...paths, privateFiles: privateFiles.present };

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
    steps.push(...(await probeAccess(probed, child.pid, serverPids, secret, runAs(uid + 1))));
    const alive = child.exitCode === null && child.signalCode === null;
    steps.push({ name: "probe", passed: alive, detail: "must survive all access checks" });
  } catch {
    steps.push({ name: "probe", passed: false, detail: "could not run isolation probe" });
  } finally {
    steps.push(await stopProbe(child, () => pool.clean(uid)));
  }
  return steps.every((step) => step.passed) ? ok(steps) : err(steps);
};
