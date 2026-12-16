import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PRIVATE_FILE_MAX_BYTES, readPrivateFile } from "./read-private-file.js";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "aiorg-private-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("readPrivateFile", () => {
  it("reads a regular file only its owner can read", async () => {
    const path = join(dir, "key");
    writeFileSync(path, "secret", { mode: 0o600 });
    expect(await readPrivateFile(path)).toEqual({ ok: true, value: "secret" });
    chmodSync(path, 0o400);
    expect((await readPrivateFile(path)).ok).toBe(true);
  });
  it.each([0o640, 0o604, 0o644, 0o610])("refuses a file with mode %o", async (mode) => {
    const path = join(dir, "key");
    writeFileSync(path, "secret");
    chmodSync(path, mode);
    const read = await readPrivateFile(path);
    expect(read).toMatchObject({ ok: false });
    expect(JSON.stringify(read)).not.toContain("secret");
  });
  it("refuses a mode-600 file an agent's user owns (the owner reads it whatever the mode)", async () => {
    const path = join(dir, "key");
    writeFileSync(path, "secret", { mode: 0o600 });
    const mine = process.getuid?.() ?? -1;
    const read = await readPrivateFile(path, (uid) => uid === mine);
    expect(read).toEqual({ ok: false, error: "owned by an agent's user" });
    expect((await readPrivateFile(path, (uid) => uid === mine + 1)).ok).toBe(true);
  });
  it("refuses a missing file, a directory and a symlink", async () => {
    expect(await readPrivateFile(join(dir, "missing"))).toEqual({ ok: false, error: "ENOENT" });
    const sub = join(dir, "sub");
    mkdirSync(sub, { mode: 0o700 });
    expect(await readPrivateFile(sub)).toMatchObject({ ok: false });
    const target = join(dir, "key");
    writeFileSync(target, "secret", { mode: 0o600 });
    symlinkSync(target, join(dir, "link"));
    expect(await readPrivateFile(join(dir, "link"))).toMatchObject({ ok: false });
  });
  it("reads a file of exactly the limit and refuses one byte more", async () => {
    const path = join(dir, "big");
    writeFileSync(path, "a".repeat(PRIVATE_FILE_MAX_BYTES), { mode: 0o600 });
    expect((await readPrivateFile(path)).ok).toBe(true);
    writeFileSync(path, "a".repeat(PRIVATE_FILE_MAX_BYTES + 1), { mode: 0o600 });
    expect(await readPrivateFile(path)).toEqual({ ok: false, error: "too large" });
  });
});
