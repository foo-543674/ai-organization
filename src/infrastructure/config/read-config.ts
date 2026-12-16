import { readFileSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { z } from "zod";
import { err, ok, type Result } from "../../domain/result.js";
import type { RoleId } from "../../domain/role.js";

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

const agentCommandSchema = z.strictObject({
  /** argv of the agent CLI, e.g. ["claude", "-p"] or ["codex", "exec", "-"]. Never run by a shell. */
  command: z.array(z.string().min(1)).min(1),
  cwd: z.string().min(1).optional(),
  /** Names of the server's environment variables the agent may see (e.g. its token). */
  passEnv: z.array(z.string().regex(ENV_NAME)).optional(),
  timeoutMs: z.int().positive().optional(),
});

const configSchema = z.strictObject({
  agentUsers: z
    .strictObject({
      firstUid: z.int().positive().default(61000),
      count: z.int().min(2).default(8),
      homes: z.string().min(1).optional(),
    })
    .refine(
      ({ firstUid, count }) => firstUid + count <= 2 ** 31,
      "Pool exceeds the signed uid range",
    )
    .prefault({}),
  contexts: z
    .strictObject({
      organization: z.string().min(1).optional(),
      owner: z.string().min(1).optional(),
    })
    .optional(),
  agents: z
    .strictObject({
      "front-desk": agentCommandSchema.optional(),
      executor: agentCommandSchema.optional(),
      "context-curator": agentCommandSchema.optional(),
    })
    .optional(),
  /** Directory holding the `aiorg` command the agents call. */
  cliBinDir: z.string().min(1).optional(),
  dispatchIntervalMs: z.int().positive().optional(),
});

/** How to start the agent for one role. Paths are absolute. */
export interface AgentCommand {
  readonly argv: readonly [string, ...string[]];
  readonly cwd?: string;
  readonly passEnv: readonly string[];
  readonly timeoutMs: number;
}

export interface AppConfig {
  readonly agentUsers: {
    readonly firstUid: number;
    readonly count: number;
    readonly homes: string;
  };
  readonly contextDirs: { readonly organization: string; readonly owner: string };
  readonly agents: Readonly<Partial<Record<RoleId, AgentCommand>>>;
  readonly cliBinDir: string;
  readonly dispatchIntervalMs: number;
}

export interface ConfigDefaults {
  readonly cwd: string;
  readonly cliBinDir: string;
}

/** Passed to an agent whose config lists no `passEnv`. The box isolation check
 * (tests/integration/agent-isolation.test.ts) decides what this may be: an agent started with
 * the default that receives any other name from the server fails there. */
export const DEFAULT_PASS_ENV = ["PATH", "HOME"] as const;
export const DEFAULT_TIMEOUT_MS = 30 * 60 * 1000;
export const DEFAULT_DISPATCH_INTERVAL_MS = 500;

export interface InvalidConfig {
  readonly kind: "invalid-config";
  readonly reason: string;
}

export const parseIsolationCheck = (
  value: string | undefined,
): Result<"always" | "when-agents", InvalidConfig> => {
  const parsed = z.enum(["always", "when-agents"]).default("when-agents").safeParse(value);
  if (!parsed.success)
    return err({
      kind: "invalid-config",
      reason: "AIORG_ISOLATION_CHECK must be always or when-agents",
    });
  return ok(parsed.data);
};

/** Turns the parsed JSON of a config file into the app's config. Relative paths are resolved
 * against the directory of the config file. */
export const parseConfig = (
  raw: unknown,
  configDir: string,
  defaults: ConfigDefaults,
): Result<AppConfig, InvalidConfig> => {
  const parsed = configSchema.safeParse(raw);
  if (!parsed.success)
    return err({ kind: "invalid-config", reason: z.prettifyError(parsed.error) });
  const at = (path: string): string => (isAbsolute(path) ? path : resolve(configDir, path));
  const agents: Partial<Record<RoleId, AgentCommand>> = {};
  for (const [role, agent] of Object.entries(parsed.data.agents ?? {})) {
    if (agent === undefined) continue;
    const [program, ...args] = agent.command;
    if (program === undefined) continue;
    agents[role as RoleId] = {
      argv: [program, ...args],
      ...(agent.cwd === undefined ? {} : { cwd: at(agent.cwd) }),
      passEnv: agent.passEnv ?? DEFAULT_PASS_ENV,
      timeoutMs: agent.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    };
  }
  const contextDir = (owner: "organization" | "owner"): string => {
    const path = parsed.data.contexts?.[owner];
    return path === undefined ? resolve(defaults.cwd, "contexts", owner) : at(path);
  };
  const users = parsed.data.agentUsers;
  return ok({
    agentUsers: {
      ...users,
      homes: users.homes === undefined ? resolve(defaults.cwd, "agent-homes") : at(users.homes),
    },
    agents,
    contextDirs: { organization: contextDir("organization"), owner: contextDir("owner") },
    cliBinDir: parsed.data.cliBinDir === undefined ? defaults.cliBinDir : at(parsed.data.cliBinDir),
    dispatchIntervalMs: parsed.data.dispatchIntervalMs ?? DEFAULT_DISPATCH_INTERVAL_MS,
  });
};

/** Reads the config file at `path`, or the defaults (no agents) when no path is given. */
export const readConfig = (
  path: string | undefined,
  defaults: ConfigDefaults,
): Result<AppConfig, InvalidConfig> => {
  if (path === undefined || path === "") return parseConfig({}, defaults.cwd, defaults);
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (cause) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    return err({ kind: "invalid-config", reason: `cannot read ${path}: ${reason}` });
  }
  return parseConfig(raw, dirname(resolve(path)), defaults);
};
