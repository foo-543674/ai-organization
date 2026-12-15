import { chmodSync, mkdtempSync, rmSync, statSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { it, expect } from "vitest";
import { ownerKey, privateDirectory } from "./owner-key.js";
it("creates a stable private key and rejects links and loose permissions", () => {
  const dir = mkdtempSync(join(tmpdir(), "key-"));
  try {
    chmodSync(dir, 0o755);
    privateDirectory(dir);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    const path = join(dir, "owner.key");
    const key = ownerKey(path);
    expect(key).toMatch(/^[\w-]{43}$/);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(ownerKey(path)).toBe(key);
    symlinkSync(path, path + ".link");
    expect(() => ownerKey(path + ".link")).toThrow();
    chmodSync(path, 0o640);
    expect(() => ownerKey(path)).toThrow();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
