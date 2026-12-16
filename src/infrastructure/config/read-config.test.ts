import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_DISPATCH_INTERVAL_MS,
  DEFAULT_TIMEOUT_MS,
  parseConfig,
  parseIsolationCheck,
} from "./read-config.js";

const defaults = { cwd: "/srv/app", cliBinDir: "/srv/app/bin" };

const agentUsers = { firstUid: 61000, count: 8, homes: "/srv/app/agent-homes" };
const contextDirs = {
  organization: "/srv/app/contexts/organization",
  owner: "/srv/app/contexts/owner",
};

describe("parseIsolationCheck", () => {
  it("defaults to when-agents when unset", () => {
    expect(parseIsolationCheck(undefined)).toEqual({ ok: true, value: "when-agents" });
  });

  it.each(["always", "when-agents"])("accepts %s", (value) => {
    expect(parseIsolationCheck(value)).toEqual({ ok: true, value });
  });

  it.each(["", "never", " always"])("rejects %j", (value) => {
    expect(parseIsolationCheck(value)).toEqual({
      ok: false,
      error: {
        kind: "invalid-config",
        reason: "AIORG_ISOLATION_CHECK must be always or when-agents",
      },
    });
  });
});

describe("parseConfig", () => {
  it.each(["fake", "claude"])("accepts the %s box with only its required environment", (name) => {
    const path = `config/box-${name}-agents.example.json`;
    const raw: unknown = JSON.parse(readFileSync(path, "utf8"));
    const result = parseConfig(raw, "/etc/aiorg", defaults);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const expected = name === "claude" ? ["PATH", "CLAUDE_CODE_OAUTH_TOKEN"] : ["PATH"];
    expect(result.value.agents.executor?.passEnv).toEqual(expected);
    expect(result.value.agents["context-curator"]?.passEnv).toEqual(expected);
  });

  it("resolves each context directory independently", () => {
    const raw = { contexts: { owner: "../shared" } };
    expect(parseConfig(raw, "/etc/aiorg", defaults)).toMatchObject({
      ok: true,
      value: { contextDirs: { ...contextDirs, owner: "/etc/shared" } },
    });
    expect(parseConfig({ contexts: { organization: "" } }, "/", defaults).ok).toBe(false);
  });

  it("has no agents and the default interval when the file is empty", () => {
    expect(parseConfig({}, "/etc/aiorg", defaults)).toEqual({
      ok: true,
      value: {
        agents: {},
        agentUsers,
        contextDirs,
        cliBinDir: "/srv/app/bin",
        dispatchIntervalMs: 500,
      },
    });
    expect(DEFAULT_DISPATCH_INTERVAL_MS).toBe(500);
  });

  it("fills defaults for an agent and resolves relative paths against the config directory", () => {
    const result = parseConfig(
      { agents: { executor: { command: ["claude", "-p"], cwd: "work" } }, cliBinDir: "bin" },
      "/etc/aiorg",
      defaults,
    );
    expect(result).toEqual({
      ok: true,
      value: {
        agents: {
          executor: {
            argv: ["claude", "-p"],
            cwd: "/etc/aiorg/work",
            passEnv: ["PATH", "HOME"],
            timeoutMs: DEFAULT_TIMEOUT_MS,
          },
        },
        agentUsers,
        contextDirs,
        cliBinDir: "/etc/aiorg/bin",
        dispatchIntervalMs: 500,
      },
    });
  });

  it("rejects an empty command", () => {
    expect(parseConfig({ agents: { executor: { command: [] } } }, "/", defaults).ok).toBe(false);
  });

  it("rejects an unknown role so a typo does not silently disable an agent", () => {
    expect(parseConfig({ agents: { executer: { command: ["x"] } } }, "/", defaults).ok).toBe(false);
  });

  it("rejects an environment variable name that is not a plain name", () => {
    const raw = { agents: { executor: { command: ["x"], passEnv: ["PATH=/tmp"] } } };
    expect(parseConfig(raw, "/", defaults).ok).toBe(false);
  });

  it("rejects a timeout of zero", () => {
    const raw = { agents: { executor: { command: ["x"], timeoutMs: 0 } } };
    expect(parseConfig(raw, "/", defaults).ok).toBe(false);
  });
});

describe("codeRepository", () => {
  const url = "https://github.com/example/repo.git";

  it("is absent unless configured, so executors get no worktree", () => {
    const result = parseConfig({}, "/etc/aiorg", defaults);
    expect(result.ok && "codeRepository" in result.value).toBe(false);
  });

  it("defaults the branch and the box paths under the working directory", () => {
    expect(parseConfig({ codeRepository: { url } }, "/etc/aiorg", defaults)).toMatchObject({
      ok: true,
      value: {
        codeRepository: {
          url,
          branch: "main",
          cloneDir: "/srv/app/code/repository.git",
          worktreesDir: "/srv/app/worktrees",
        },
      },
    });
  });

  it("resolves relative clone and worktree paths against the config directory", () => {
    const raw = { codeRepository: { url, branch: "dev/x", clone: "c.git", worktrees: "../w" } };
    expect(parseConfig(raw, "/etc/aiorg", defaults)).toMatchObject({
      ok: true,
      value: {
        codeRepository: {
          branch: "dev/x",
          cloneDir: "/etc/aiorg/c.git",
          worktreesDir: "/etc/w",
        },
      },
    });
  });

  it("accepts the claude box's repository", () => {
    const raw: unknown = JSON.parse(readFileSync("config/box-claude-agents.example.json", "utf8"));
    expect(parseConfig(raw, "/etc/aiorg", defaults)).toMatchObject({
      ok: true,
      value: {
        codeRepository: {
          url: "https://github.com/foo-543674/ai-organization.git",
          branch: "main",
          cloneDir: "/box/code/ai-organization.git",
          worktreesDir: "/box/worktrees",
        },
      },
    });
  });

  it.each(["file:///srv/upstream", "https://example.com/r.git"])("accepts %s", (value) => {
    expect(parseConfig({ codeRepository: { url: value } }, "/", defaults).ok).toBe(true);
  });

  it.each([
    "http://example.com/r.git",
    "https://user:token@example.com/r.git",
    "https://token@example.com/r.git",
    "ssh://git@example.com/r.git",
    "git@example.com:r.git",
    "ext::sh -c touch% /tmp/x",
    "file://host/srv/r",
    "file:relative",
    "/srv/upstream",
    "",
  ])("rejects the url %j", (value) => {
    expect(parseConfig({ codeRepository: { url: value } }, "/", defaults).ok).toBe(false);
  });

  it.each(["-main", "a..b", "main.lock", "main/", "a//b", "main.", "", "a b", "a:b", "a~1"])(
    "rejects the branch %j",
    (branch) => {
      expect(parseConfig({ codeRepository: { url, branch } }, "/", defaults).ok).toBe(false);
    },
  );

  it("rejects unknown keys", () => {
    const raw = { codeRepository: { url, token: "x" } };
    expect(parseConfig(raw, "/", defaults).ok).toBe(false);
  });
});

it.each([{ firstUid: 0 }, { count: 1 }, { count: 2.5 }, { firstUid: 2147483647 }])(
  "rejects invalid pool %j",
  (users) => {
    expect(parseConfig({ agentUsers: users }, "/", defaults).ok).toBe(false);
  },
);
it("accepts the minimum pool and resolves homes relative to config", () => {
  expect(
    parseConfig({ agentUsers: { firstUid: 1, count: 2, homes: "users" } }, "/cfg", defaults),
  ).toMatchObject({
    ok: true,
    value: { agentUsers: { firstUid: 1, count: 2, homes: "/cfg/users" } },
  });
});
