import { readFileSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { z } from "zod";
import type { ListedAuthor } from "../../domain/pull-request-discussion.js";
import type { MergePolicy } from "../../domain/pull-request-watch.js";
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

/**
 * Where the Organization's code is cloned from: a repository over HTTPS or a local repository by
 * absolute file URL (tests). The URL never carries credentials: with `publish`, the server sends
 * a read-only App token in git's environment to clone and fetch over https (ADR 0006 decision 1),
 * so a repository only the Organization can see works too; without it, the repository must be
 * public. Other transports, including
 * ones that run commands (ext::) or carry credentials in the URL, are refused.
 */
const repositoryUrl = z.string().refine((raw) => {
  if (!URL.canParse(raw)) return false;
  const url = new URL(raw);
  if (url.username !== "" || url.password !== "") return false;
  if (url.protocol === "https:") return url.hostname !== "";
  return url.protocol === "file:" && url.hostname === "" && raw.startsWith("file:///");
}, "codeRepository.url must be https://host/... or file:///absolute/path without credentials");

/** A branch name that git cannot read as an option or a range, and that is a valid ref. */
const branchName = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._/-]*$/)
  .refine(
    (name) => !name.includes("..") && !name.includes("//") && !/(\.lock|\/|\.)$/.test(name),
    "codeRepository.branch is not a valid branch name",
  );

/** GitHub's REST root: https, or plain http on the loopback interface (tests). */
const apiUrl = z
  .string()
  .refine((raw) => {
    if (!URL.canParse(raw)) return false;
    const url = new URL(raw);
    if (url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "")
      return false;
    return (
      url.protocol === "https:" ||
      (url.protocol === "http:" && (url.hostname === "127.0.0.1" || url.hostname === "localhost"))
    );
  }, "codeRepository.publish.github.apiUrl must be https://... (or http://127.0.0.1 for tests)")
  .transform((raw) => raw.replace(/\/+$/, ""));

/** One line of text without characters git or a header could read as structure. */
const identityText = z
  .string()
  .min(1)
  .max(200)
  // eslint-disable-next-line no-control-regex -- refusing control characters is the point
  .regex(/^[^\u0000-\u001f\u007f<>]+$/);

/**
 * How the executor's commits are published (ADR 0007): the Organization's GitHub App (whose
 * tokens the server issues and keeps), the commits' author, the business-term list checked
 * before anything is pushed (or the explicit choice not to look for terms), and how long one
 * `aiorg checks` waits.
 */
const publishFields = z.strictObject({
  github: z.strictObject({
    /** owner/name of the code repository on GitHub. */
    repository: z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/),
    /** The App's id or client id (both identify it in the JWT). */
    appId: z.union([z.int().positive(), z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/)]),
    installationId: z.int().positive().optional(),
    privateKeyFile: z.string().min(1).default("/run/secrets/github_app_key"),
    apiUrl: apiUrl.default("https://api.github.com"),
  }),
  author: z.strictObject({ name: identityText, email: identityText.regex(/^[^\s@]+@[^\s@]+$/) }),
  businessTermsFile: z.string().min(1).optional(),
  /**
   * "off": the Organization publishes only where its business terms are no leak (e.g.
   * repositories visible inside the Organization only), so terms are not looked for. Secrets
   * still are. Only this explicit value turns the term check off: a missing or empty list keeps
   * refusing (owner, 2026-12-17; ADR 0007 decision 4).
   */
  businessTermsCheck: z.literal("off").optional(),
  // One `aiorg checks` must answer within Claude Code's default Bash timeout (2 minutes), or
  // the agent's tool kills it before it prints anything; the agent runs it again while pending.
  checksWaitMs: z.int().positive().max(110_000).default(90_000),
  checksPollMs: z.int().positive().default(15_000),
  /** How often the server reads the pull requests of tasks awaiting them (ADR 0008 decision 3). */
  pullRequestWatchMs: z.int().positive().default(60_000),
  /**
   * How the tasks' pull requests get merged (ADR 0008 decision 25): "auto-merge" (the default),
   * the server reserves GitHub's auto-merge on them (and merges one GitHub already finds
   * mergeable), and asks the owner for what only the owner can give; "external", the repository
   * has its own merge process (one that forbids auto-merge, say), so the server neither reserves
   * nor merges and waits for the pull request to be merged or closed.
   */
  merge: z.enum(["auto-merge", "external"]).default("auto-merge"),
  /**
   * The GitHub accounts whose comments on a task's pull request go to its executor as quoted data
   * (ADR 0008 decision 7): the owner and the reviewers the owner chose, AI bot accounts included
   * (`<name>[bot]`). Matched by login, case-insensitively, never by display name; with `id` (the
   * account's database id, `GET /users/<login>`), the id must match too. Anyone else's comments
   * are never given to an agent.
   */
  commentAuthors: z
    .array(
      z.strictObject({
        login: z.string().regex(/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})(?:\[bot\])?$/),
        id: z.int().positive().optional(),
      }),
    )
    .default([]),
});

/** A list to check against and "do not check" contradict each other: the box does not start. */
const publishSchema = publishFields.refine(
  (publish) => publish.businessTermsFile === undefined || publish.businessTermsCheck === undefined,
  {
    error: 'codeRepository.publish has both businessTermsFile and businessTermsCheck "off"',
    path: ["businessTermsCheck"],
  },
);

/**
 * An https remote must be the repository the App's tokens are issued for, on the GitHub the API
 * belongs to (github.com for api.github.com, else the API's own host), since pushes carry a token.
 */
const samePlace = (repository: {
  url: string;
  publish?: { github: { repository: string; apiUrl: string } } | undefined;
}) => {
  if (repository.publish === undefined) return true;
  const url = new URL(repository.url);
  if (url.protocol !== "https:") return true;
  const apiHost = new URL(repository.publish.github.apiUrl).host;
  const gitHost = apiHost === "api.github.com" ? "github.com" : apiHost;
  return (
    url.host === gitHost &&
    url.pathname.replace(/\.git$/, "") === `/${repository.publish.github.repository}`
  );
};

const configSchema = z.strictObject({
  /** Language for questions, results and context additions read by the owner. */
  ownerLanguage: z
    .string()
    .trim()
    .min(1)
    .max(40)
    .regex(/^[\p{L}\p{M} ()-]+$/u)
    .optional(),
  /** The Organization's code repository; each executor's task gets a worktree of it. */
  codeRepository: z
    .strictObject({
      url: repositoryUrl,
      branch: branchName.default("main"),
      clone: z.string().min(1).optional(),
      worktrees: z.string().min(1).optional(),
      publish: publishSchema.optional(),
    })
    .refine(samePlace, "codeRepository.url must be the repository of publish.github.repository")
    .optional(),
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
  readonly ownerLanguage?: string;
  readonly agentUsers: {
    readonly firstUid: number;
    readonly count: number;
    readonly homes: string;
  };
  readonly contextDirs: { readonly organization: string; readonly owner: string };
  readonly agents: Readonly<Partial<Record<RoleId, AgentCommand>>>;
  readonly cliBinDir: string;
  readonly dispatchIntervalMs: number;
  /** Absent when the Organization has no code repository: executors then get no worktree. */
  readonly codeRepository?: CodeRepository;
}

/** The Organization's code repository and where the box keeps its clone and task worktrees. */
export interface CodeRepository {
  readonly url: string;
  readonly branch: string;
  readonly cloneDir: string;
  readonly worktreesDir: string;
  /** Absent: the executor edits the worktree and reports the diff, and nothing is published. */
  readonly publish?: CodePublishing;
}

/** How the executor's commits are published (ADR 0007). Paths are absolute. */
export interface CodePublishing {
  readonly github: {
    readonly owner: string;
    readonly repository: string;
    readonly appId: string;
    readonly installationId?: number;
    readonly privateKeyFile: string;
    readonly apiUrl: string;
  };
  readonly author: { readonly name: string; readonly email: string };
  readonly businessTerms: BusinessTermsCheck;
  readonly checksWaitMs: number;
  readonly checksPollMs: number;
  readonly pullRequestWatchMs: number;
  /** Who merges the tasks' pull requests (ADR 0008 decision 25). */
  readonly merge: MergePolicy;
  /** Whose pull request comments the executor is given (ADR 0008 decision 7). */
  readonly commentAuthors: readonly ListedAuthor[];
}

/**
 * How business terms are looked for before a push or a pull request (ADR 0007 decision 4):
 * against the list in `file`; not at all, because the config says so explicitly; or not
 * configured, which refuses every push and pull request.
 */
export type BusinessTermsCheck =
  | { readonly kind: "list"; readonly file: string }
  | { readonly kind: "off" }
  | { readonly kind: "unconfigured" };

export interface ConfigDefaults {
  readonly cwd: string;
  readonly cliBinDir: string;
}

/** Passed to an agent whose config lists no `passEnv`. The agent policy (tests/agent-policy.yaml,
 * `agentEnvironment.defaultFromServer`), read by the box isolation check
 * (tests/integration/agent-isolation.test.ts), decides what this may be: an agent started with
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
  const repository = parsed.data.codeRepository;
  const publishing = (
    publish: z.infer<typeof publishSchema> | undefined,
  ): { publish?: CodePublishing } => {
    if (publish === undefined) return {};
    const {
      github,
      author,
      businessTermsFile,
      businessTermsCheck,
      checksWaitMs,
      checksPollMs,
      pullRequestWatchMs,
      merge,
      commentAuthors,
    } = publish;
    const businessTerms: BusinessTermsCheck =
      businessTermsFile !== undefined
        ? { kind: "list", file: at(businessTermsFile) }
        : businessTermsCheck === "off"
          ? { kind: "off" }
          : { kind: "unconfigured" };
    const [owner = "", name = ""] = github.repository.split("/");
    return {
      publish: {
        github: {
          owner,
          repository: name,
          appId: String(github.appId),
          ...(github.installationId === undefined ? {} : { installationId: github.installationId }),
          privateKeyFile: at(github.privateKeyFile),
          apiUrl: github.apiUrl,
        },
        author,
        businessTerms,
        checksWaitMs,
        checksPollMs,
        pullRequestWatchMs,
        merge,
        commentAuthors: commentAuthors.map(({ login, id }) => ({
          login,
          ...(id === undefined ? {} : { id }),
        })),
      },
    };
  };
  const codeRepository: { codeRepository?: CodeRepository } =
    repository === undefined
      ? {}
      : {
          codeRepository: {
            url: repository.url,
            branch: repository.branch,
            cloneDir: at(repository.clone ?? resolve(defaults.cwd, "code", "repository.git")),
            worktreesDir: at(repository.worktrees ?? resolve(defaults.cwd, "worktrees")),
            ...publishing(repository.publish),
          },
        };
  const { ownerLanguage } = parsed.data;
  return ok({
    ...codeRepository,
    ...(ownerLanguage === undefined ? {} : { ownerLanguage }),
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
