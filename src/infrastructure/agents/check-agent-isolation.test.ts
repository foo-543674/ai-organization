import { describe, expect, it } from "vitest";
import { probeAccess } from "./check-agent-isolation.js";

const paths = { dbPath: "/data/db", keyFile: "/data/key", contexts: ["/context"] };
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

  it("fails closed if even the context cannot be read", async () => {
    const steps = await probeAccess(paths, 123, pids, "secret", () => Promise.resolve(denied));
    expect(steps.at(-1)?.passed).toBe(false);
  });
});
