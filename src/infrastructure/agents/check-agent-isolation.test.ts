import { describe, expect, it } from "vitest";
import { probeAccess } from "./check-agent-isolation.js";

const paths = { dbPath: "/data/db", keyFile: "/data/key", contexts: ["/context"] };
const denied = { code: 1, output: "", denied: true };
const allowed = { code: 0, output: "", denied: false };

describe("agent isolation", () => {
  it("requires denied private access and readable context", async () => {
    const steps = await probeAccess(paths, 123, "secret", (command, args) => {
      if (command !== "ls") return Promise.resolve(denied);
      return Promise.resolve(args.includes("/context") ? allowed : { ...denied, code: 2 });
    });
    expect(steps.map((step) => step.passed)).toEqual([true, true, true, true, true, true]);
  });

  it.each([
    allowed,
    { ...denied, output: "secret" },
    { ...denied, code: 127 },
    { ...denied, denied: false },
  ])("rejects access, leaks and broken commands without logging output", async (result) => {
    const steps = await probeAccess(paths, 123, "secret", () => Promise.resolve(result));
    expect(steps.slice(0, 5).every((step) => !step.passed)).toBe(true);
    expect(JSON.stringify(steps)).not.toContain("secret");
  });

  it("fails closed if even the context cannot be read", async () => {
    const steps = await probeAccess(paths, 123, "secret", () => Promise.resolve(denied));
    expect(steps.at(-1)?.passed).toBe(false);
  });
});
