import { describe, expect, it } from "vitest";
import { DEFAULT_DISPATCH_INTERVAL_MS, DEFAULT_TIMEOUT_MS, parseConfig } from "./read-config.js";

const defaults = { cwd: "/srv/app", cliBinDir: "/srv/app/bin" };

const contextDirs = {
  organization: "/srv/app/data/contexts/organization",
  owner: "/srv/app/data/contexts/owner",
};

describe("parseConfig", () => {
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
      value: { agents: {}, contextDirs, cliBinDir: "/srv/app/bin", dispatchIntervalMs: 500 },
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
