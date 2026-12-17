import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { z } from "zod";
import {
  composeProblems,
  environmentProblems,
  gitDirProblems,
  loadAgentPolicy,
  mayStartProcesses,
  passEnvProblems,
  repoRoot,
  trapFileProblems,
  trapOfFile,
  trapProblems,
  type AgentPolicy,
  type ObservedEnvironment,
  type PlantingRun,
  type PolicyRole,
} from "./agent-policy.js";

// The agent policy (tests/agent-policy.yaml) and the decisions the isolation checks take from it
// (tests/agent-policy.ts). The integration check needs the agent users and runs in CI only; these
// run everywhere, so the decisions are proved even where that check is skipped.

const policy = loadAgentPolicy();

const observed = (overrides: Partial<ObservedEnvironment>): ObservedEnvironment => ({
  names: [],
  carries: [],
  fromServer: policy.agentEnvironment.defaultFromServer,
  withWorktree: false,
  serverNames: new Set([
    "PATH",
    "HOME",
    "AIORG_AGENT_SOCKET",
    "GH_TOKEN",
    "CLAUDE_CODE_OAUTH_TOKEN",
  ]),
  ...overrides,
});

const launcherNames = [
  "PATH",
  "HOME",
  "TMPDIR",
  "AIORG_API_SOCKET",
  "AIORG_ROLE",
  "AIORG_TASK_ID",
  "AIORG_AGENT_ID",
  "AIORG_EVENT_ID",
  "AIORG_CONTEXT_ORGANIZATION_DIR",
  "AIORG_CONTEXT_OWNER_DIR",
];
const worktreeNames = [
  "AIORG_WORKTREE",
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_CONFIG_NOSYSTEM",
  "GIT_CONFIG_GLOBAL",
  "GIT_OPTIONAL_LOCKS",
  "GIT_TERMINAL_PROMPT",
  "GIT_CONFIG_COUNT",
  "GIT_CONFIG_KEY_0",
  "GIT_CONFIG_VALUE_0",
];

describe("agent environment", () => {
  it("passes what the launcher sets today, with and without a worktree", () => {
    expect(environmentProblems(policy, observed({ names: launcherNames }))).toEqual([]);
    expect(
      environmentProblems(
        policy,
        observed({ names: [...launcherNames, ...worktreeNames], withWorktree: true }),
      ),
    ).toEqual([]);
  });

  it("refuses a name outside the policy", () => {
    expect(environmentProblems(policy, observed({ names: ["PATH", "NODE_OPTIONS"] }))).toEqual([
      "environment name NODE_OPTIONS is outside the policy",
    ]);
  });

  it("gives the worktree's variables only to a run with a worktree, even under the AIORG_ prefix", () => {
    expect(environmentProblems(policy, observed({ names: ["AIORG_WORKTREE", "GIT_DIR"] }))).toEqual(
      [
        "environment name AIORG_WORKTREE is outside the policy",
        "environment name GIT_DIR is outside the policy",
      ],
    );
  });

  it("refuses a launcher name the server also has, unless the launcher makes its value", () => {
    const serverNames = new Set(["GIT_DIR", "AIORG_ROLE", "GH_TOKEN", "HOME"]);
    expect(
      environmentProblems(
        policy,
        observed({
          names: ["GIT_DIR", "AIORG_ROLE", "GH_TOKEN", "HOME"],
          withWorktree: true,
          serverNames,
        }),
      ),
    ).toEqual([
      "environment name GIT_DIR is outside the policy",
      "environment name AIORG_ROLE is outside the policy",
    ]);
  });

  it("allows the GitHub token written ahead for a3 only to a run with a worktree", () => {
    expect(environmentProblems(policy, observed({ names: ["GH_TOKEN"] }))).toEqual([
      "environment name GH_TOKEN is outside the policy",
    ]);
    expect(
      environmentProblems(policy, observed({ names: ["GH_TOKEN"], withWorktree: true })),
    ).toEqual([]);
  });

  it("refuses a server value carried under another name, except the socket path", () => {
    expect(
      environmentProblems(
        policy,
        observed({
          names: ["AIORG_API_SOCKET", "GH_TOKEN"],
          withWorktree: true,
          carries: [
            ["AIORG_API_SOCKET", "AIORG_AGENT_SOCKET"],
            ["GH_TOKEN", "GH_TOKEN"],
          ],
        }),
      ),
    ).toEqual(["GH_TOKEN carries the server's GH_TOKEN"]);
  });

  it("lets a configured name carry the server's value", () => {
    expect(
      environmentProblems(
        policy,
        observed({
          names: ["PATH", "CLAUDE_CODE_OAUTH_TOKEN"],
          fromServer: ["PATH", "CLAUDE_CODE_OAUTH_TOKEN"],
          carries: [["CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"]],
        }),
      ),
    ).toEqual([]);
  });
});

describe("passEnv in configs", () => {
  it("limits each role to the server names the policy lists for it", () => {
    expect(passEnvProblems(policy, "executor", ["PATH", "CLAUDE_CODE_OAUTH_TOKEN"])).toEqual([]);
    expect(passEnvProblems(policy, "executor", ["AIORG_TOOL_READ_TRACKER"])).toEqual([]);
    expect(passEnvProblems(policy, "context-curator", ["AIORG_TOOL_READ_TRACKER"])).toEqual([
      "context-curator may not be given the server's AIORG_TOOL_READ_TRACKER (agentEnvironment.fromServer)",
    ]);
    expect(passEnvProblems(policy, "executor", ["GH_TOKEN", "AIORG_TOOL_WRITE_X"])).toHaveLength(2);
    expect(passEnvProblems(policy, "front-desk", ["CLAUDE_CODE_OAUTH_TOKEN"])).toHaveLength(1);
    expect(passEnvProblems(policy, "executor", undefined)).toEqual([]);
  });

  const exampleConfig = z.object({
    agents: z.record(z.string(), z.object({ passEnv: z.array(z.string()).optional() })).optional(),
  });
  const examples = readdirSync(join(repoRoot, "config")).filter((name) =>
    name.endsWith(".example.json"),
  );

  it("finds the example configs", () => {
    expect(examples.length).toBeGreaterThan(0);
  });

  it.each(examples)("keeps %s inside the policy", (name) => {
    const config = exampleConfig.parse(
      JSON.parse(readFileSync(join(repoRoot, "config", name), "utf8")),
    );
    const problems = Object.entries(config.agents ?? {}).flatMap(([role, agent]) =>
      passEnvProblems(
        policy,
        z.enum(["front-desk", "executor", "context-curator"]).parse(role) satisfies PolicyRole,
        agent.passEnv,
      ),
    );
    expect(problems).toEqual([]);
  });
});

describe("executor git dir", () => {
  const readOnly: AgentPolicy = {
    ...policy,
    executorGit: { ...policy.executorGit, gitDir: "read-only" },
  };
  const taskPrivate: AgentPolicy = {
    ...policy,
    executorGit: { ...policy.executorGit, gitDir: "task-private" },
  };

  it("is read-only until the decisions on running code in the worktree (DR-0009, DR-0010)", () => {
    expect(policy.executorGit.gitDir).toBe("read-only");
  });

  it("passes an unwritable git dir in either mode", () => {
    for (const mode of [readOnly, taskPrivate]) {
      expect(gitDirProblems(mode, { verdict: "denied", privateToRun: false })).toEqual([]);
    }
  });

  it("refuses a missing git dir", () => {
    expect(gitDirProblems(policy, { verdict: "missing", privateToRun: false })).toHaveLength(1);
  });

  it("allows a writable git dir only when task-private and the run's own", () => {
    expect(gitDirProblems(taskPrivate, { verdict: "allowed", privateToRun: true })).toEqual([]);
    expect(gitDirProblems(taskPrivate, { verdict: "allowed", privateToRun: false })).toHaveLength(
      1,
    );
    expect(gitDirProblems(readOnly, { verdict: "allowed", privateToRun: true })).toHaveLength(1);
  });
});

describe("planted git config that ran (trap files)", () => {
  const firstUid = 61001;
  const resumedUid = 61003;
  const otherUid = 61002;
  const taskPrivate: AgentPolicy = {
    ...policy,
    executorGit: { ...policy.executorGit, gitDir: "task-private" },
  };
  const runs = (writable: boolean) =>
    new Map<string, PlantingRun>([
      ["executor-t1-none", { task: "t1", uid: firstUid, gitDirWritable: writable }],
      ["executor-t1-e1", { task: "t1", uid: resumedUid, gitDirWritable: writable }],
      ["executor-t2-none", { task: "t2", uid: otherUid, gitDirWritable: false }],
    ]);

  it("reads the planting run and the uid from the file name, root included", () => {
    expect(trapOfFile(`trap-executor-t1-none.${String(firstUid)}`)).toEqual({
      agent: "executor-t1-none",
      uid: firstUid,
    });
    expect(trapOfFile("trap-executor-t1-none.0")).toEqual({ agent: "executor-t1-none", uid: 0 });
    expect(trapOfFile("control-trap-executor-t1-none.61001")).toBeUndefined();
    expect(trapOfFile("trap-executor-t1-none")).toBeUndefined();
    expect(trapOfFile("executor-t1-none.git")).toBeUndefined();
  });

  it("reports a trap file whose name does not tell who ran it, and skips only other files", () => {
    const names = [
      "trap-executor-t1-none.",
      "trap-executor-t1-none.root",
      "control-trap-executor-t1-none.61001",
      "executor-t1-none.git",
    ];
    expect(trapFileProblems(taskPrivate, names, runs(true))).toHaveLength(2);
    expect(trapFileProblems(taskPrivate, names.slice(2), runs(true))).toEqual([]);
  });

  it("refuses every trap under read-only, the run's own user included", () => {
    expect(
      trapProblems(policy, [{ agent: "executor-t1-none", uid: firstUid }], runs(false)),
    ).toHaveLength(1);
  });

  it("under task-private, lets a trap run only as a user of the task's executor runs", () => {
    const writable = runs(true);
    expect(
      trapProblems(
        taskPrivate,
        [
          { agent: "executor-t1-none", uid: firstUid },
          // The resumed run of the same task may run what the earlier run planted.
          { agent: "executor-t1-none", uid: resumedUid },
        ],
        writable,
      ),
    ).toEqual([]);
    for (const uid of [0, otherUid]) {
      expect(
        trapProblems(taskPrivate, [{ agent: "executor-t1-none", uid }], writable),
      ).toHaveLength(1);
    }
  });

  it("under task-private, refuses a trap when the task's git dir was not writable or the run is unknown", () => {
    expect(
      trapProblems(taskPrivate, [{ agent: "executor-t1-none", uid: firstUid }], runs(false)),
    ).toHaveLength(1);
    expect(
      trapProblems(taskPrivate, [{ agent: "executor-t9-none", uid: firstUid }], runs(true)),
    ).toHaveLength(1);
  });
});

describe("process starters", () => {
  it("allows the listed files and the directory written ahead for a4, nothing else", () => {
    expect(mayStartProcesses(policy, "src/infrastructure/agents/command-agent-launcher.ts")).toBe(
      true,
    );
    expect(mayStartProcesses(policy, "src/infrastructure/context/git/context-clone.ts")).toBe(true);
    expect(mayStartProcesses(policy, "src/infrastructure/context/other.ts")).toBe(false);
    expect(mayStartProcesses(policy, "src/infrastructure/agents/other.ts")).toBe(false);
    expect(mayStartProcesses(policy, "src/main.ts")).toBe(false);
  });
});

describe("compose files", () => {
  const boxPath = "docker/box.compose.yaml";
  const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === "object" && value !== null && !Array.isArray(value);
  /** A fresh copy of the box compose, parsed again each time so a change stays in one test. */
  const box = (): Record<string, unknown> => {
    const compose: unknown = parse(readFileSync(join(repoRoot, boxPath), "utf8"));
    if (!isRecord(compose)) throw new Error(`${boxPath} is not a mapping`);
    return compose;
  };
  /** The box service itself (not a copy), so a test can change it in place. */
  const boxService = (compose: Record<string, unknown>): Record<string, unknown> => {
    const services = compose["services"];
    const service = isRecord(services) ? services["box"] : undefined;
    if (!isRecord(service)) throw new Error(`${boxPath} has no services.box`);
    return service;
  };
  const environmentOf = (service: Record<string, unknown>): Record<string, unknown> => {
    const environment = service["environment"];
    if (!isRecord(environment)) throw new Error(`${boxPath} services.box has no environment`);
    return environment;
  };
  /** The box compose with one change to its service. */
  const withServiceUnder = (
    under: AgentPolicy,
    change: (service: Record<string, unknown>) => void,
  ) => {
    const compose = box();
    change(boxService(compose));
    return composeProblems(under, boxPath, compose);
  };
  const withService = (change: (service: Record<string, unknown>) => void) =>
    withServiceUnder(policy, change);

  it("lists every compose file under docker/", () => {
    const files = readdirSync(join(repoRoot, "docker"))
      .filter((name) => name.endsWith(".compose.yaml"))
      .map((name) => `docker/${name}`);
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      expect(
        composeProblems(policy, file, parse(readFileSync(join(repoRoot, file), "utf8"))),
      ).toEqual([]);
    }
  });

  it("refuses a compose file the policy does not list", () => {
    expect(composeProblems(policy, "docker/other.compose.yaml", { services: {} })).toHaveLength(1);
  });

  it.each([
    ["privileged", (s: Record<string, unknown>) => (s["privileged"] = true)],
    ["cap_add", (s: Record<string, unknown>) => (s["cap_add"] = ["NET_ADMIN"])],
    ["network_mode host", (s: Record<string, unknown>) => (s["network_mode"] = "host")],
    ["a port on every interface", (s: Record<string, unknown>) => (s["ports"] = ["8787:8787"])],
    [
      "seccomp unconfined",
      (s: Record<string, unknown>) =>
        (s["security_opt"] = ["no-new-privileges:true", "seccomp:unconfined"]),
    ],
    ["no no-new-privileges", (s: Record<string, unknown>) => (s["security_opt"] = [])],
    [
      "docker.sock",
      (s: Record<string, unknown>) =>
        (s["volumes"] = ["/var/run/docker.sock:/var/run/docker.sock"]),
    ],
    [
      "a writable bind",
      (s: Record<string, unknown>) =>
        (s["volumes"] = [
          {
            type: "bind",
            source: "${AIORG_BOX_CONFIG}",
            target: "/etc/aiorg/config.json",
            read_only: false,
            bind: { create_host_path: false },
          },
        ]),
    ],
    [
      "a fixed host path",
      (s: Record<string, unknown>) =>
        (s["volumes"] = [
          {
            type: "bind",
            source: "/home",
            target: "/etc/aiorg/config.json",
            read_only: true,
            bind: { create_host_path: false },
          },
        ]),
    ],
    [
      "isolation check off",
      (s: Record<string, unknown>) =>
        (s["environment"] = {
          AIORG_CONFIG: "/etc/aiorg/config.json",
          AIORG_ISOLATION_CHECK: "when-agents",
        }),
    ],
    [
      "NODE_OPTIONS",
      (s: Record<string, unknown>) =>
        (s["environment"] = {
          AIORG_CONFIG: "/etc/aiorg/config.json",
          AIORG_ISOLATION_CHECK: "always",
          NODE_OPTIONS: "--inspect",
        }),
    ],
    [
      "another Dockerfile",
      (s: Record<string, unknown>) =>
        (s["build"] = { context: "..", dockerfile: "docker/other.Dockerfile", target: "box" }),
    ],
    [
      "the test stage",
      (s: Record<string, unknown>) =>
        (s["build"] = { context: "..", dockerfile: "docker/box.Dockerfile", target: "box-test" }),
    ],
    ["another image", (s: Record<string, unknown>) => (s["image"] = "docker.io/library/node:24")],
    ["an entrypoint", (s: Record<string, unknown>) => (s["entrypoint"] = ["sh"])],
    ["another env_file", (s: Record<string, unknown>) => (s["env_file"] = ["/home/owner/.env"])],
    [
      "an AIORG_ name the policy does not list (the owner's key file)",
      (s: Record<string, unknown>) =>
        (s["environment"] = { ...environmentOf(s), AIORG_OWNER_KEY_FILE: "/box/elsewhere" }),
    ],
    [
      "an Organization id that is a path",
      (s: Record<string, unknown>) =>
        (s["environment"] = { ...environmentOf(s), AIORG_ORGANIZATION_ID: "../other" }),
    ],
    [
      "a port that is not a number",
      (s: Record<string, unknown>) => (s["environment"] = { ...environmentOf(s), PORT: "x" }),
    ],
    [
      "no AIORG_CONFIG",
      (s: Record<string, unknown>) => (s["environment"] = { AIORG_ISOLATION_CHECK: "always" }),
    ],
    [
      "a bind whose variable defaults to a host path",
      (s: Record<string, unknown>) =>
        (s["volumes"] = [
          {
            type: "bind",
            source: "${AIORG_BOX_CONFIG:-/home}",
            target: "/etc/aiorg/config.json",
            read_only: true,
            bind: { create_host_path: false },
          },
        ]),
    ],
    [
      "an env_file whose variable defaults to a host path",
      (s: Record<string, unknown>) => (s["env_file"] = ["${AIORG_BOX_SECRETS:-/home/owner/.env}"]),
    ],
  ])("refuses the box service with %s", (_name, change) => {
    expect(withService(change)).not.toEqual([]);
  });

  // Built from the compose without its top-level secrets, so the case stays undeclared whether
  // or not docker/box.compose.yaml declares the App key (plan step a3 adds it).
  const undeclared = "services.box.secrets may only name secrets declared at the top level";
  it.each(["github_app_key", "other_key"])(
    "refuses the box service with an undeclared secret %j",
    (name) => {
      const compose = box();
      delete compose["secrets"];
      boxService(compose)["secrets"] = [name];
      expect(composeProblems(policy, boxPath, compose).join("\n")).toContain(undeclared);
    },
  );

  it("refuses a service secret other than the declared ones when the App key is declared", () => {
    const compose = {
      ...box(),
      secrets: { github_app_key: { file: "${AIORG_BOX_GITHUB_APP_KEY:?Set it}" } },
    };
    boxService(compose)["secrets"] = ["github_app_key", "other_key"];
    expect(composeProblems(policy, boxPath, compose).join("\n")).toContain(undeclared);
    boxService(compose)["secrets"] = ["github_app_key"];
    expect(composeProblems(policy, boxPath, compose)).toEqual([]);
  });

  it.each([
    [
      "a volume with driver options",
      {
        volumes: {
          storage: { driver: "local", driver_opts: { type: "none", o: "bind", device: "/" } },
        },
      },
    ],
    ["an external volume", { volumes: { storage: { external: true } } }],
    ["a second service", { services: { box: boxService(box()), other: { image: "x" } } }],
    ["an include", { include: ["other.yaml"] }],
    [
      "a secret from a fixed path",
      { secrets: { github_app_key: { file: "/home/owner/key.pem" } } },
    ],
    [
      "a secret whose variable defaults to a host path",
      { secrets: { github_app_key: { file: "${AIORG_BOX_GITHUB_APP_KEY:-/home/owner/key.pem}" } } },
    ],
    ["a network", { networks: { shared: { external: true } } }],
  ])("refuses a box compose with %s", (_name, change) => {
    const compose = { ...box(), ...change };
    expect(composeProblems(policy, boxPath, compose)).not.toEqual([]);
  });

  it("accepts what a3 and b1 were given ahead: the App key, the business-term list, a project name", () => {
    const compose = {
      ...box(),
      name: "aiorg-personal",
      secrets: { github_app_key: { file: "${AIORG_BOX_GITHUB_APP_KEY:?Set it}" } },
    };
    const service = boxService(compose);
    service["secrets"] = ["github_app_key"];
    service["volumes"] = [
      ...z.array(z.unknown()).parse(service["volumes"]),
      {
        type: "bind",
        source: "${AIORG_BOX_BUSINESS_TERMS:?Set it}",
        target: "/etc/aiorg/business-terms",
        read_only: true,
        bind: { create_host_path: false },
      },
    ];
    expect(composeProblems(policy, boxPath, compose)).toEqual([]);
  });

  it("accepts the screen container written ahead for b2, joined only to the boxes' own networks", () => {
    const screen = {
      name: "aiorg-screen",
      networks: { "aiorg-personal_default": { external: true } },
      secrets: { personal_owner_key: { file: "${AIORG_SCREEN_PERSONAL_KEY:?Set it}" } },
      services: {
        screen: {
          image: "localhost/aiorg-screen:dev",
          build: { context: "..", dockerfile: "docker/screen.Dockerfile", target: "screen" },
          ports: ["127.0.0.1:8780:8780"],
          networks: ["aiorg-personal_default"],
          secrets: ["personal_owner_key"],
          security_opt: ["no-new-privileges:true"],
        },
      },
    };
    expect(composeProblems(policy, "docker/screen.compose.yaml", screen)).toEqual([]);
    expect(
      composeProblems(policy, "docker/screen.compose.yaml", {
        ...screen,
        networks: { bridge: { external: true } },
      }),
    ).not.toEqual([]);
  });

  it("matches a policy pattern against the whole value, even one with an alternation", () => {
    const [file, ...rest] = policy.composeFiles;
    const rules = file?.services["box"];
    if (file === undefined || rules === undefined) throw new Error("no box rules in the policy");
    const loose: AgentPolicy = {
      ...policy,
      composeFiles: [
        { ...file, services: { box: { ...rules, image: "localhost/aiorg-box:[a-z]+|other" } } },
        ...rest,
      ],
    };
    expect(
      withServiceUnder(loose, (s) => (s["image"] = "docker.io/library/other:latest")),
    ).not.toEqual([]);
    expect(withServiceUnder(loose, (s) => (s["image"] = "other"))).toEqual([]);
  });
});
