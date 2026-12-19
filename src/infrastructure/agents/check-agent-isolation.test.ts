import { chmodSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { CodePublishing } from "../config/read-config.js";
import {
  BOX_APP_KEY,
  BOX_BUSINESS_TERMS,
  checkPrivateFiles,
  privateFilesOf,
  probeAccess,
} from "./check-agent-isolation.js";

const publishing = (
  privateKeyFile: string,
  businessTerms: CodePublishing["businessTerms"],
): CodePublishing => ({
  github: {
    owner: "example",
    repository: "repository",
    appId: "1",
    privateKeyFile,
    apiUrl: "https://api.github.com",
  },
  author: { name: "aiorg test", email: "aiorg-test@example.invalid" },
  merge: "auto-merge",
  pullRequestWatchMs: 60_000,
  businessTerms,
  checksWaitMs: 1,
  checksPollMs: 1,
  commentAuthors: [],
});

describe("the private files the startup check keeps from the agents", () => {
  const mounts = [
    { name: "github app key", path: BOX_APP_KEY },
    { name: "business-term list", path: BOX_BUSINESS_TERMS },
  ];

  it("checks the box compose's mounts even when nothing is published", () => {
    expect(privateFilesOf(undefined)).toEqual(mounts);
  });

  it("checks the mounted list after the term check is turned off", () => {
    expect(privateFilesOf(publishing(BOX_APP_KEY, { kind: "off" }))).toEqual(mounts);
  });

  it("checks each mount once when the config names the mounts", () => {
    const list = { kind: "list", file: BOX_BUSINESS_TERMS } as const;
    expect(privateFilesOf(publishing(BOX_APP_KEY, list))).toEqual(mounts);
  });

  it("checks the files the config names besides the mounts", () => {
    const list = { kind: "list", file: "/srv/terms" } as const;
    expect(privateFilesOf(publishing("/srv/key.pem", list))).toEqual([
      { name: "github app key", path: "/srv/key.pem" },
      { name: "github app key", path: BOX_APP_KEY },
      { name: "business-term list", path: "/srv/terms" },
      { name: "business-term list", path: BOX_BUSINESS_TERMS },
    ]);
  });
});

const paths = {
  dbPath: "/data/db",
  keyFile: "/data/key",
  contexts: ["/context"],
  privateFiles: [],
};
const denied = { code: 1, output: "", denied: true };
const allowed = { code: 0, output: "", denied: false };
const pids = [456, 1];

describe("agent isolation", () => {
  it("requires denied private access and readable context", async () => {
    const steps = await probeAccess(paths, 123, pids, "secret", (command, args) => {
      if (command !== "ls") return Promise.resolve(denied);
      return Promise.resolve(args.includes("/context") ? allowed : { ...denied, code: 2 });
    });
    expect(steps).toHaveLength(8);
    expect(steps.every((step) => step.passed)).toBe(true);
  });

  it.each(pids)("rejects a readable server environment at pid %i", async (pid) => {
    const readable = `/proc/${String(pid)}/environ`;
    const steps = await probeAccess({ ...paths, contexts: [] }, 123, pids, "secret", (_, args) =>
      Promise.resolve(args.includes(readable) ? allowed : denied),
    );
    expect(steps.filter((step) => !step.passed).map((step) => step.name)).toEqual([
      "server environment",
    ]);
  });

  it.each([
    allowed,
    { ...denied, output: "secret" },
    { ...denied, code: 127 },
    { ...denied, denied: false },
  ])("rejects access, leaks and broken commands without logging output", async (result) => {
    const steps = await probeAccess(paths, 123, pids, "secret", () => Promise.resolve(result));
    expect(steps.slice(0, 7).every((step) => !step.passed)).toBe(true);
    expect(JSON.stringify(steps)).not.toContain("secret");
  });

  it("probes each private file as the agent's user and fails only the one it could read", async () => {
    const privateFiles = [
      { name: "github app key", path: "/run/secrets/github_app_key" },
      { name: "business-term list", path: "/etc/aiorg/business-terms" },
    ];
    const run = (command: string, args: readonly string[]) => {
      if (command === "ls") return Promise.resolve(args.includes("/context") ? allowed : denied);
      return Promise.resolve(args.includes("/etc/aiorg/business-terms") ? allowed : denied);
    };
    const steps = await probeAccess({ ...paths, privateFiles }, 123, pids, "secret", run);
    expect(steps).toHaveLength(10);
    expect(steps.find((step) => step.name === "github app key")?.passed).toBe(true);
    expect(steps.filter((step) => !step.passed).map((step) => step.name)).toEqual([
      "business-term list",
    ]);
  });

  it("fails closed if even the context cannot be read", async () => {
    const steps = await probeAccess(paths, 123, pids, "secret", () => Promise.resolve(denied));
    expect(steps.at(-1)?.passed).toBe(false);
  });
});

describe("private files seen from the server", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "aiorg-private-files-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const file = (mode: number) => {
    const path = join(dir, "key");
    writeFileSync(path, "the content");
    chmodSync(path, mode);
    return [{ name: "github app key", path }];
  };
  const nobody = () => false;

  it("passes a file only its owner can read and hands it on to the agent probe", async () => {
    const files = file(0o600);
    const { steps, present } = await checkPrivateFiles(files, nobody);
    expect(steps).toEqual([
      { name: "github app key", passed: true, detail: "private to the server" },
    ]);
    expect(present).toEqual(files);
  });

  it("passes an absent file without probing it", async () => {
    const files = [{ name: "business-term list", path: join(dir, "missing") }];
    const { steps, present } = await checkPrivateFiles(files, nobody);
    expect(steps).toEqual([{ name: "business-term list", passed: true, detail: "absent" }]);
    expect(present).toEqual([]);
  });

  it.each([0o640, 0o604, 0o644])("fails a file with mode %o without its content", async (mode) => {
    const { steps, present } = await checkPrivateFiles(file(mode), nobody);
    expect(steps.map((step) => step.passed)).toEqual([false]);
    expect(present).toEqual([]);
    expect(JSON.stringify(steps)).not.toContain("the content");
  });

  it("fails a file an agent's user owns, whatever its mode", async () => {
    const files = file(0o600);
    const owner = statSync(files[0]?.path ?? "").uid;
    const { steps } = await checkPrivateFiles(files, (uid) => uid === owner);
    expect(steps).toEqual([
      { name: "github app key", passed: false, detail: "owned by an agent's user" },
    ]);
  });

  it("fails a directory in place of the file", async () => {
    const { steps } = await checkPrivateFiles([{ name: "github app key", path: dir }], nobody);
    expect(steps.map((step) => step.passed)).toEqual([false]);
  });
});
