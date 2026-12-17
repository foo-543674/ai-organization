import { mkdtempSync, rmSync, mkdirSync, writeFileSync, existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { it, expect, afterEach } from "vitest";
import { agentUserPool, ownedByAgentUser } from "./agent-user-pool.js";

it.each([
  [60999, false],
  [61000, true],
  [61003, true],
  [61004, false],
])("counts uid %i as an agent's user: %s", (uid, owned) => {
  expect(ownedByAgentUser({ firstUid: 61000, count: 4 })(uid)).toBe(owned);
});

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const setup = (stuck = false) => {
  const procRoot = mkdtempSync(join(tmpdir(), "pool-"));
  dirs.push(procRoot);
  mkdirSync(join(procRoot, "1"));
  const state = (value: string) => {
    writeFileSync(join(procRoot, "1/status"), "State:\t" + value + " (test)\nUid:\t1 2 61000 4\n");
  };
  state("S");
  const killed: number[] = [];
  const quarantined: number[] = [];
  const homes = join(procRoot, "homes");
  const pool = agentUserPool(
    { firstUid: 61000, count: 2, homes },
    {
      procRoot,
      spawnKill: (uid) => {
        killed.push(uid);
        if (!stuck) state("Z");
        return Promise.resolve();
      },
      setOwner: () => Promise.resolve(),
      retryMs: 0,
      quarantine: (uid) => quarantined.push(uid),
    },
  );
  return { pool, killed, quarantined, state };
};
it("cleans previous runs, ignores zombies, resets homes and queues in order", async () => {
  const { pool, killed } = setup();
  const a = await pool.acquire();
  const b = await pool.acquire();
  expect(killed).toEqual([61000]);
  expect(statSync(a.home).mode & 0o777).toBe(0o700);
  const file = join(a.home, "leftover");
  writeFileSync(file, "old");
  const first = pool.acquire();
  const second = pool.acquire();
  await pool.release(a.uid);
  expect(await first).toEqual(a);
  expect(existsSync(file)).toBe(false);
  await pool.release(b.uid);
  expect(await second).toEqual(b);
});
it("reports a process left behind only for a user taken out of the pool", async () => {
  const { pool, state } = setup(true);
  state("Z");
  const a = await pool.acquire();
  const b = await pool.acquire();
  // A leased or released user is not "left behind", even while it runs (a new lease).
  state("R");
  expect(await pool.leftBehind(a.uid)).toBe(false);
  // The stuck process survives the clean on release, so the user is quarantined.
  await pool.release(a.uid);
  expect(await pool.leftBehind(a.uid)).toBe(true);
  state("Z");
  expect(await pool.leftBehind(a.uid)).toBe(false);
  expect(await pool.leftBehind(b.uid)).toBe(false);
});
it("retires a leased user: stops its processes and never leases it again", async () => {
  const { pool, killed, quarantined, state } = setup();
  const a = await pool.acquire();
  state("R");
  killed.length = 0;
  await pool.retire(a.uid);
  expect(killed).toEqual([61000]);
  expect(quarantined).toEqual([61000]);
  expect((await pool.acquire()).uid).toBe(61001);
  await expect(pool.retire(a.uid)).rejects.toThrow();
});
it("quarantines survivors and refuses unsafe kill targets", async () => {
  const { pool, state, killed, quarantined } = setup(true);
  state("Z");
  const a = await pool.acquire();
  state("R");
  await pool.release(a.uid);
  expect(killed).toHaveLength(20);
  expect(quarantined).toEqual([61000]);
  expect((await pool.acquire()).uid).toBe(61001);
  for (const uid of [0, 60999, 61002]) await expect(pool.kill(uid)).rejects.toThrow();
  expect(killed).toHaveLength(20);
});
