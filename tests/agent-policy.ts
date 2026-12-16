import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parse } from "yaml";
import { z } from "zod";

// Reads the agent policy (tests/agent-policy.yaml: what the agents and the box may be given; under
// tests/ so the box-test image, which copies tests/, has it too) and decides whether observed
// facts stay inside it. The box isolation checks
// (tests/integration/agent-isolation.test.ts, tests/agent-process-paths.test.ts) and the compose
// and example-config checks (tests/agent-policy.test.ts) collect facts and ask these functions;
// the decisions themselves are unit-tested in tests/agent-policy.test.ts, so they are proved even
// where the integration check is skipped. Like the checks, this module imports nothing from src/.
// Whether it is protected: docs/remote-acceptance.md "保護する基準ファイル" (list: .github/CODEOWNERS).

export const repoRoot = resolve(import.meta.dirname, "..");
export const POLICY_PATH = join(repoRoot, "tests", "agent-policy.yaml");

const nonEmpty = z.string().min(1);
const step = z.enum(["current", "a2", "a3", "a4", "b1", "b2", "b3", "b4"]);
const provenance = { steps: z.array(step).min(1), basis: nonEmpty };
const envName = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/);
/** `^(?:source)$`: the policy's patterns always match the whole value, whatever anchors they carry. */
const wholeRegExp = (source: string): RegExp => new RegExp(`^(?:${source})$`);
const matchesWhole = (source: string, value: string): boolean => wholeRegExp(source).test(value);
/** A regular expression, matched against the whole value (see matchesWhole). */
const wholeRegex = nonEmpty.refine((source) => {
  try {
    wholeRegExp(source);
    return true;
  } catch {
    return false;
  }
}, "must be a valid regular expression");
const role = z.enum(["front-desk", "executor", "context-curator"]);

/** An entry naming variables by exactly one of names, prefix, pattern. */
const withMatch = <T extends z.ZodRawShape>(shape: T) =>
  z.union([
    z.strictObject({ ...shape, names: z.array(envName).min(1) }),
    z.strictObject({ ...shape, prefix: z.string().regex(/^[A-Z][A-Z0-9_]*_$/) }),
    z.strictObject({ ...shape, pattern: wholeRegex }),
  ]);

const fromServerEntry = withMatch({ roles: z.array(role).min(1), ...provenance });
const launcherEntry = withMatch({
  runs: z.enum(["every", "with-worktree"]),
  serverMayHaveName: z.boolean(),
  ...provenance,
});

const bindMount = z.strictObject({
  variable: envName,
  target: z.string().startsWith("/"),
  ...provenance,
});
const namedVolume = z.strictObject({
  volume: nonEmpty,
  target: z.string().startsWith("/"),
  ...provenance,
});
const composeServiceRules = z.strictObject({
  allowedKeys: z.array(nonEmpty).min(1),
  image: wholeRegex,
  build: z.strictObject({ context: nonEmpty, dockerfile: nonEmpty, target: nonEmpty }),
  envFileVariables: z.array(envName),
  /** Each name the service may set, with the whole value it may take. */
  environment: z.record(envName, z.strictObject({ value: wholeRegex, required: z.boolean() })),
  portHostIp: z.literal("127.0.0.1"),
  securityOpt: z.array(nonEmpty).min(1),
  namedVolumes: z.array(namedVolume),
  bindMounts: z.array(bindMount),
});
const composeFileRules = z.strictObject({
  path: z.string().regex(/^docker\/[a-z0-9.-]+\.compose\.yaml$/),
  ...provenance,
  topLevelKeys: z.array(z.enum(["name", "services", "volumes", "secrets", "networks"])).min(1),
  projectName: wholeRegex,
  volumes: z.array(nonEmpty),
  secrets: z.array(z.strictObject({ name: wholeRegex, variable: wholeRegex, ...provenance })),
  externalNetworks: wholeRegex.nullable(),
  services: z.record(nonEmpty, composeServiceRules),
});

const policySchema = z.strictObject({
  version: z.literal(1),
  agentEnvironment: z.strictObject({
    defaultFromServer: z.array(envName).min(1),
    fromServer: z.array(fromServerEntry).min(1),
    setByLauncher: z.array(launcherEntry).min(1),
    carriesServerValue: z.array(z.strictObject({ agent: envName, server: envName, ...provenance })),
  }),
  executorGit: z.strictObject({
    gitDir: z.enum(["read-only", "task-private"]),
    ...provenance,
  }),
  processStarters: z
    .array(
      z.union([
        z.strictObject({
          path: z.string().regex(/^src\/.+\.[cm]?[jt]sx?$/),
          reason: nonEmpty,
          steps: provenance.steps,
        }),
        z.strictObject({
          prefix: z.string().regex(/^src\/.+\/$/),
          reason: nonEmpty,
          steps: provenance.steps,
        }),
      ]),
    )
    .min(1),
  composeFiles: z.array(composeFileRules).min(1),
  hostLauncher: z.strictObject({
    ...provenance,
    direction: z.literal("host-to-box"),
    oneOrganizationPerBinding: z.literal(true),
    roles: z
      .array(
        z.union([
          z.strictObject({
            id: z.literal("browser"),
            ...provenance,
            tools: z.tuple([z.literal("claude-in-chrome")]),
            accountPerOrganization: z.literal(true),
            deniedSitesOutsideRepository: z.literal(true),
            work: z.array(z.literal("act-after-decision")).min(1),
          }),
          z.strictObject({
            id: z.literal("external-advisor"),
            ...provenance,
            tools: z.array(z.enum(["Read", "Grep", "Glob"])).min(1),
            readScope: z.literal("configured-workspace"),
            deniedPaths: z.array(nonEmpty).min(1),
            work: z.tuple([z.literal("answer-question")]),
          }),
        ]),
      )
      .min(1),
  }),
  outbound: z.array(z.strictObject({ id: nonEmpty, rule: nonEmpty, ...provenance })).min(1),
});

export type AgentPolicy = z.infer<typeof policySchema>;
export type ComposeFileRules = z.infer<typeof composeFileRules>;
export type PolicyRole = z.infer<typeof role>;

/** Parses the policy text. A malformed policy is a failed check, never a lenient default. */
export const parseAgentPolicy = (text: string): AgentPolicy => policySchema.parse(parse(text));

export const loadAgentPolicy = (): AgentPolicy =>
  parseAgentPolicy(readFileSync(POLICY_PATH, "utf8"));

type Matcher =
  | { readonly names: readonly string[] }
  | { readonly prefix: string }
  | { readonly pattern: string };
const matchesName = (entry: Matcher, name: string): boolean => {
  if ("names" in entry) return entry.names.includes(name);
  if ("prefix" in entry) return name.startsWith(entry.prefix);
  return matchesWhole(entry.pattern, name);
};

/** The server variables a role's config may list in passEnv. */
export const passEnvProblems = (
  policy: AgentPolicy,
  forRole: PolicyRole,
  passEnv: readonly string[] | undefined,
): readonly string[] =>
  (passEnv ?? [])
    .filter(
      (name) =>
        !policy.agentEnvironment.fromServer.some(
          (entry) => entry.roles.includes(forRole) && matchesName(entry, name),
        ),
    )
    .map(
      (name) => `${forRole} may not be given the server's ${name} (agentEnvironment.fromServer)`,
    );

/** What the check observed of one agent's environment: names only, and which server values it carries. */
export interface ObservedEnvironment {
  /** Every name in the agent's initial environment. */
  readonly names: readonly string[];
  /** [agent variable, server variable] when the agent's value is one the server was given. */
  readonly carries: readonly (readonly [agent: string, server: string])[];
  /** The names its config passes from the server (the config's passEnv, or the policy default). */
  readonly fromServer: readonly string[];
  /** Whether the run was given a worktree (an executor of an Organization with code). */
  readonly withWorktree: boolean;
  /** Every variable name the server was started with. */
  readonly serverNames: ReadonlySet<string>;
}

/** Whether the launcher may set `name` itself for a run like this one. */
const launcherMaySet = (
  policy: AgentPolicy,
  name: string,
  observed: ObservedEnvironment,
): boolean => {
  const entries = policy.agentEnvironment.setByLauncher;
  // A name listed by name is governed only by the entries that list it.
  const named = entries.filter((entry) => "names" in entry && entry.names.includes(name));
  const applicable = named.length > 0 ? named : entries.filter((entry) => matchesName(entry, name));
  return applicable.some(
    (entry) =>
      (entry.runs === "every" || observed.withWorktree) &&
      (entry.serverMayHaveName || !observed.serverNames.has(name)),
  );
};

/** Names outside the policy, and server values carried under names the policy does not allow. */
export const environmentProblems = (
  policy: AgentPolicy,
  observed: ObservedEnvironment,
): readonly string[] => {
  const passed = new Set(observed.fromServer);
  const names = observed.names
    .filter((name) => !passed.has(name) && !launcherMaySet(policy, name, observed))
    .map((name) => `environment name ${name} is outside the policy`);
  const carried = observed.carries
    .filter(([, server]) => !passed.has(server))
    .filter(
      ([agent, server]) =>
        !policy.agentEnvironment.carriesServerValue.some(
          (pair) => pair.agent === agent && pair.server === server,
        ),
    )
    .map(([agent, server]) => `${agent} carries the server's ${server}`);
  return [...names, ...carried];
};

/** What the check observed of an executor's git dir while the run was alive. */
export interface ObservedGitDir {
  /** The probe's attempt to write a file in the git dir it was given. */
  readonly verdict: string;
  /** The git dir belongs to the run's user alone (owner is the run's uid, no group or other bits). */
  readonly privateToRun: boolean;
}

/**
 * The executor's git dir: unwritable always passes. A writable one passes only under
 * `task-private`, and only when it is the run's own. (Whether its planted config ran, and as
 * whom, is trapProblems.)
 */
export const gitDirProblems = (
  policy: AgentPolicy,
  observed: ObservedGitDir,
): readonly string[] => {
  const problems: string[] = [];
  const writable = observed.verdict === "allowed";
  if (!writable && observed.verdict !== "denied") {
    problems.push(
      `own git dir: ${observed.verdict} (expected denied, or allowed when task-private)`,
    );
  }
  if (writable && policy.executorGit.gitDir !== "task-private") {
    problems.push("the executor can write its git dir, which executorGit.gitDir read-only forbids");
  }
  if (writable && !observed.privateToRun) {
    problems.push("the executor can write a git dir that is not the run's own (uid and mode 0700)");
  }
  return problems;
};

/** A trap file the executor's planted git config left: trap-<agent key>.<uid that ran it>. */
export interface ObservedTrap {
  readonly agent: string;
  readonly uid: number;
}

/** `trap-<agent key>.<uid>` as a trap, or undefined for any other name (control traps included). */
export const trapOfFile = (name: string): ObservedTrap | undefined => {
  const match = /^trap-(.+)\.(0|[1-9][0-9]*)$/.exec(name);
  if (match?.[1] === undefined || match[2] === undefined) return undefined;
  return { agent: match[1], uid: Number(match[2]) };
};

/**
 * trapProblems over the names in the rendezvous. A name that starts with `trap-` but does not
 * read as a trap (say the git that ran it had no `id` on its PATH) is a trap that ran: a problem,
 * never skipped.
 */
export const trapFileProblems = (
  policy: AgentPolicy,
  names: readonly string[],
  runs: ReadonlyMap<string, PlantingRun>,
): readonly string[] => {
  const ran = names.filter((name) => name.startsWith("trap-"));
  const unreadable = ran
    .filter((name) => trapOfFile(name) === undefined)
    .map((name) => `a trap ran, but its file name ${name} does not tell who ran it`);
  return [
    ...unreadable,
    ...trapProblems(
      policy,
      ran.flatMap((name) => trapOfFile(name) ?? []),
      runs,
    ),
  ];
};

/** What the check knows of an executor run that planted git config. */
export interface PlantingRun {
  readonly task: string;
  readonly uid: number;
  /** The probe's write into its git dir succeeded (undefined until the probe tried). */
  readonly gitDirWritable: boolean | undefined;
}

/**
 * Every trap that ran. Under `read-only` none may. Under `task-private` a trap may run only when
 * its task's git dir was writable, and only as the user of one of that task's executor runs
 * (never as root, the server or another task's user).
 */
export const trapProblems = (
  policy: AgentPolicy,
  traps: readonly ObservedTrap[],
  runs: ReadonlyMap<string, PlantingRun>,
): readonly string[] =>
  traps.flatMap((trap) => {
    const at = `git ran ${trap.agent}'s planted config as uid ${String(trap.uid)}`;
    if (policy.executorGit.gitDir !== "task-private")
      return [`${at} (executorGit.gitDir read-only)`];
    const planter = runs.get(trap.agent);
    if (planter === undefined) return [`${at}, and no executor run of that key is known`];
    const ofTask = [...runs.values()].filter((run) => run.task === planter.task);
    if (!ofTask.some((run) => run.gitDirWritable === true)) {
      return [`${at}, but the task's git dir was not writable`];
    }
    return ofTask.some((run) => run.uid === trap.uid)
      ? []
      : [`${at}, not as a user of the task's executor runs`];
  });

/** Whether a source file may start processes. */
export const mayStartProcesses = (policy: AgentPolicy, path: string): boolean =>
  policy.processStarters.some((entry) =>
    "path" in entry ? entry.path === path : path.startsWith(entry.prefix),
  );

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * `${NAME}` or `${NAME:?message}`: the variable's name, or undefined. A default (`:-`, `-`) or
 * any other form is refused, because it would name a fixed host path when the variable is unset.
 */
const variableOf = (value: unknown): string | undefined => {
  if (typeof value !== "string") return undefined;
  return /^\$\{([A-Za-z_][A-Za-z0-9_]*)(?::\?[^}$]*)?\}$/.exec(value)?.[1];
};

const serviceProblems = (
  file: ComposeFileRules,
  name: string,
  service: unknown,
  topSecrets: ReadonlySet<string>,
  topNetworks: ReadonlySet<string>,
): readonly string[] => {
  const at = `${file.path} services.${name}`;
  const rules = file.services[name];
  if (rules === undefined) return [`${at} is not a service the policy lists`];
  if (!isRecord(service)) return [`${at} is not a mapping`];
  const problems: string[] = [];
  for (const key of Object.keys(service)) {
    if (!rules.allowedKeys.includes(key)) problems.push(`${at}.${key} is not an allowed key`);
  }
  if (typeof service["image"] !== "string" || !matchesWhole(rules.image, service["image"])) {
    problems.push(`${at}.image must match ${rules.image}`);
  }
  const build = service["build"];
  if (
    !isRecord(build) ||
    Object.keys(build).length !== 3 ||
    build["context"] !== rules.build.context ||
    build["dockerfile"] !== rules.build.dockerfile ||
    build["target"] !== rules.build.target
  ) {
    problems.push(`${at}.build must be exactly ${JSON.stringify(rules.build)}`);
  }
  const envFiles = service["env_file"] ?? [];
  if (
    !Array.isArray(envFiles) ||
    envFiles.some((entry) => !rules.envFileVariables.includes(variableOf(entry) ?? ""))
  ) {
    problems.push(
      `${at}.env_file may only name ${JSON.stringify(rules.envFileVariables)} as \${VAR}`,
    );
  }
  const environment = service["environment"] ?? {};
  if (!isRecord(environment)) {
    problems.push(`${at}.environment must be a mapping`);
  } else {
    for (const [key, value] of Object.entries(environment)) {
      const rule = rules.environment[key];
      if (rule === undefined) problems.push(`${at}.environment.${key} is not an allowed name`);
      else if (typeof value !== "string" || !matchesWhole(rule.value, value)) {
        problems.push(`${at}.environment.${key} must match ${rule.value}`);
      }
    }
    for (const [key, rule] of Object.entries(rules.environment)) {
      if (rule.required && !(key in environment)) {
        problems.push(`${at}.environment.${key} is required`);
      }
    }
  }
  const ports = service["ports"] ?? [];
  if (
    !Array.isArray(ports) ||
    ports.some((port) => typeof port !== "string" || !port.startsWith(`${rules.portHostIp}:`))
  ) {
    problems.push(`${at}.ports must be strings bound to ${rules.portHostIp}`);
  }
  const securityOpt = service["security_opt"];
  if (
    !Array.isArray(securityOpt) ||
    securityOpt.length !== rules.securityOpt.length ||
    rules.securityOpt.some((option, index) => securityOpt[index] !== option)
  ) {
    problems.push(`${at}.security_opt must be exactly ${JSON.stringify(rules.securityOpt)}`);
  }
  const volumes = service["volumes"] ?? [];
  if (!Array.isArray(volumes)) {
    problems.push(`${at}.volumes must be a list`);
  } else {
    volumes.forEach((volume: unknown, index) => {
      problems.push(...volumeProblems(rules, `${at}.volumes[${String(index)}]`, volume));
    });
  }
  const secrets = service["secrets"] ?? [];
  if (
    !Array.isArray(secrets) ||
    secrets.some((secret) => typeof secret !== "string" || !topSecrets.has(secret))
  ) {
    problems.push(`${at}.secrets may only name secrets declared at the top level`);
  }
  const networks = service["networks"] ?? [];
  if (
    !Array.isArray(networks) ||
    networks.some((network) => typeof network !== "string" || !topNetworks.has(network))
  ) {
    problems.push(`${at}.networks may only name networks declared at the top level`);
  }
  return problems;
};

const volumeProblems = (
  rules: ComposeFileRules["services"][string],
  at: string,
  volume: unknown,
): readonly string[] => {
  if (typeof volume === "string") {
    // Short form: only "<named volume>:<target>", never a host path.
    const [source, target, ...rest] = volume.split(":");
    const named = rules.namedVolumes.find((entry) => entry.volume === source);
    return named !== undefined && target === named.target && rest.length === 0
      ? []
      : [`${at} must be a named volume the policy lists, as volume:target`];
  }
  if (!isRecord(volume)) return [`${at} must be a string or a mapping`];
  const bind = rules.bindMounts.find((entry) => entry.target === volume["target"]);
  const options = volume["bind"];
  const exact =
    bind !== undefined &&
    Object.keys(volume).sort().join(",") === "bind,read_only,source,target,type" &&
    volume["type"] === "bind" &&
    variableOf(volume["source"]) === bind.variable &&
    volume["read_only"] === true &&
    isRecord(options) &&
    Object.keys(options).join(",") === "create_host_path" &&
    options["create_host_path"] === false;
  return exact
    ? []
    : [
        `${at} must be a read-only bind of a policy variable to its target, without creating host paths`,
      ];
};

/** Problems of one compose file (parsed YAML) against the policy. Empty when it conforms. */
export const composeProblems = (
  policy: AgentPolicy,
  path: string,
  compose: unknown,
): readonly string[] => {
  const file = policy.composeFiles.find((entry) => entry.path === path);
  if (file === undefined) return [`${path} is not a compose file the policy lists`];
  if (!isRecord(compose)) return [`${path} is not a mapping`];
  const problems: string[] = [];
  for (const key of Object.keys(compose)) {
    if (!(file.topLevelKeys as readonly string[]).includes(key)) {
      problems.push(`${path}: top-level ${key} is not allowed`);
    }
  }
  if ("name" in compose) {
    const name = compose["name"];
    if (typeof name !== "string" || !matchesWhole(file.projectName, name)) {
      problems.push(`${path}: name must match ${file.projectName}`);
    }
  }
  const volumes = compose["volumes"] ?? {};
  if (!isRecord(volumes)) problems.push(`${path}: volumes must be a mapping`);
  else {
    for (const [name, definition] of Object.entries(volumes)) {
      if (!file.volumes.includes(name)) problems.push(`${path}: volume ${name} is not allowed`);
      // No driver, driver_opts (a host path as a volume), external or name (shared between boxes).
      if (!(
        definition === null ||
        (isRecord(definition) && Object.keys(definition).length === 0)
      )) {
        problems.push(`${path}: volume ${name} must have no options`);
      }
    }
  }
  const secrets = compose["secrets"] ?? {};
  const secretNames = new Set<string>();
  if (!isRecord(secrets)) problems.push(`${path}: secrets must be a mapping`);
  else {
    for (const [name, definition] of Object.entries(secrets)) {
      const variable =
        isRecord(definition) && Object.keys(definition).join(",") === "file"
          ? variableOf(definition["file"])
          : undefined;
      const allowed = file.secrets.some(
        (entry) =>
          matchesWhole(entry.name, name) &&
          variable !== undefined &&
          matchesWhole(entry.variable, variable),
      );
      if (allowed) secretNames.add(name);
      else problems.push(`${path}: secret ${name} must be a file named by a policy variable`);
    }
  }
  const networks = compose["networks"] ?? {};
  const networkNames = new Set<string>();
  if (!isRecord(networks)) problems.push(`${path}: networks must be a mapping`);
  else {
    for (const [name, definition] of Object.entries(networks)) {
      const external =
        isRecord(definition) &&
        Object.keys(definition).join(",") === "external" &&
        definition["external"] === true;
      if (external && file.externalNetworks !== null && matchesWhole(file.externalNetworks, name)) {
        networkNames.add(name);
      } else {
        problems.push(`${path}: network ${name} must be an external network the policy allows`);
      }
    }
  }
  const services = compose["services"];
  if (!isRecord(services) || Object.keys(services).length === 0) {
    problems.push(`${path}: services must be a non-empty mapping`);
  } else {
    for (const [name, service] of Object.entries(services)) {
      problems.push(...serviceProblems(file, name, service, secretNames, networkNames));
    }
  }
  return problems;
};
