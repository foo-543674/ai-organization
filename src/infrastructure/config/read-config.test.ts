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
  it("trims the optional owner's language", () => {
    const result = parseConfig({ ownerLanguage: " Japanese " }, "/", defaults);
    expect(result).toMatchObject({ ok: true, value: { ownerLanguage: "Japanese" } });
    const absent = parseConfig({}, "/", defaults);
    if (!absent.ok) throw new Error("empty config refused");
    expect(absent.value.ownerLanguage).toBeUndefined();
  });

  it.each([" ", "a".repeat(41), "English2", "a\nb", "a\u0000b"])(
    "rejects invalid owner language %j",
    (ownerLanguage) => {
      expect(parseConfig({ ownerLanguage }, "/", defaults).ok).toBe(false);
    },
  );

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

describe("codeRepository.publish", () => {
  const url = "https://github.com/example/repo.git";
  const publish = {
    github: { repository: "example/repo", appId: 123 },
    author: { name: "example-app[bot]", email: "1+example-app[bot]@users.noreply.github.com" },
  };
  const parse = (overrides: Record<string, unknown>, repositoryUrl = url) =>
    parseConfig(
      { codeRepository: { url: repositoryUrl, publish: { ...publish, ...overrides } } },
      "/etc/aiorg",
      defaults,
    );

  it("defaults the key file, the API and the waits, and splits the repository", () => {
    expect(parse({ businessTermsFile: "terms" })).toMatchObject({
      ok: true,
      value: {
        codeRepository: {
          publish: {
            github: {
              owner: "example",
              repository: "repo",
              appId: "123",
              privateKeyFile: "/run/secrets/github_app_key",
              apiUrl: "https://api.github.com",
            },
            author: publish.author,
            businessTerms: { kind: "list", file: "/etc/aiorg/terms" },
            checksWaitMs: 90_000,
            checksPollMs: 15_000,
          },
        },
      },
    });
  });

  describe("business terms (owner, 2026-12-17)", () => {
    const termsOf = (overrides: Record<string, unknown>) => {
      const result = parse(overrides);
      return result.ok ? result.value.codeRepository?.publish?.businessTerms : result.error.kind;
    };

    it("checks against the list when only the list is configured", () => {
      expect(termsOf({ businessTermsFile: "/srv/terms" })).toEqual({
        kind: "list",
        file: "/srv/terms",
      });
    });

    it("turns the term check off only when the config says off", () => {
      expect(termsOf({ businessTermsCheck: "off" })).toEqual({ kind: "off" });
    });

    it("refuses to start when both the list and off are configured", () => {
      const result = parse({ businessTermsFile: "/srv/terms", businessTermsCheck: "off" });
      expect(result.ok).toBe(false);
      expect(JSON.stringify(result)).toContain("businessTermsCheck");
    });

    it("leaves the terms unconfigured when neither is given (pushes are then refused)", () => {
      expect(termsOf({})).toEqual({ kind: "unconfigured" });
    });

    it("refuses any other value than off", () => {
      for (const value of ["on", "OFF", "", false, true, null])
        expect(parse({ businessTermsCheck: value }).ok).toBe(false);
    });
  });

  describe("commentAuthors (ADR 0008 decision 7)", () => {
    const authorsOf = (overrides: Record<string, unknown>) => {
      const result = parse(overrides);
      return result.ok ? result.value.codeRepository?.publish?.commentAuthors : result.error.kind;
    };

    it("lists nobody by default, so no comment reaches an agent", () => {
      expect(authorsOf({})).toEqual([]);
    });

    it("takes logins, bot accounts and optional ids", () => {
      expect(
        authorsOf({
          commentAuthors: [{ login: "Owner-1", id: 42 }, { login: "review-app[bot]" }],
        }),
      ).toEqual([{ login: "Owner-1", id: 42 }, { login: "review-app[bot]" }]);
    });

    it.each([
      [["owner"]],
      [[{ login: "" }]],
      [[{ login: "-owner" }]],
      [[{ login: "Display Name" }]],
      [[{ login: "owner", id: 0 }]],
      [[{ login: "owner", name: "Owner" }]],
    ])("refuses %j", (commentAuthors) => {
      expect(authorsOf({ commentAuthors })).toBe("invalid-config");
    });
  });

  describe("merge (removed by ADR 0009)", () => {
    it("starts without it: the server follows the repository's own settings", () => {
      expect(parse({}).ok).toBe(true);
    });

    it.each(["auto-merge", "external", "", null])(
      "refuses %j, naming the key to delete and why",
      (merge) => {
        const result = parse({ merge });
        expect(result.ok).toBe(false);
        if (result.ok) return;
        expect(result.error.kind).toBe("invalid-config");
        expect(result.error.reason).toContain("codeRepository.publish.merge");
        expect(result.error.reason).toContain("delete it");
        expect(result.error.reason).toContain("ADR 0009");
      },
    );
  });

  it("refuses an https remote that is not the App's repository", () => {
    expect(parse({}, "https://github.com/other/repo.git").ok).toBe(false);
    expect(parse({}, "https://github.com/example/repo").ok).toBe(true);
    expect(parse({}, "file:///srv/upstream").ok).toBe(true);
  });

  it("refuses an https remote on another host than the API's GitHub (pushes carry a token)", () => {
    expect(parse({}, "https://gitlab.example.com/example/repo.git").ok).toBe(false);
    const enterprise = { ...publish.github, apiUrl: "https://ghe.example.com/api/v3" };
    expect(parse({ github: enterprise }, "https://ghe.example.com/example/repo.git").ok).toBe(true);
    expect(parse({ github: enterprise }, url).ok).toBe(false);
  });

  it.each([
    "http://api.example.com",
    "https://user:pw@api.github.com",
    "https://api.github.com?x=1",
    "ftp://api.github.com",
  ])("refuses the API root %j", (apiUrl) => {
    expect(parse({ github: { ...publish.github, apiUrl } }).ok).toBe(false);
  });

  it("accepts a loopback API root for tests and drops a trailing slash", () => {
    const loopback = { ...publish.github, apiUrl: "http://127.0.0.1:9/" };
    expect(parse({ github: loopback }, "file:///srv/upstream")).toMatchObject({
      ok: true,
      value: { codeRepository: { publish: { github: { apiUrl: "http://127.0.0.1:9" } } } },
    });
  });

  it.each([
    { name: "bot\nInjected: x", email: "a@b" },
    { name: "bot <x>", email: "a@b" },
    { name: "bot", email: "not-an-email" },
    { name: "", email: "a@b" },
  ])("refuses the author %j", (author) => {
    expect(parse({ author }).ok).toBe(false);
  });

  // Above 110 s, one `aiorg checks` could outlive Claude Code's default 2-minute Bash timeout.
  it.each([0, 110_001])("refuses a checks wait of %d ms", (checksWaitMs) => {
    expect(parse({ checksWaitMs }).ok).toBe(false);
  });

  it("refuses an invalid repository name", () => {
    expect(parse({ github: { ...publish.github, repository: "no-slash" } }).ok).toBe(false);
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
