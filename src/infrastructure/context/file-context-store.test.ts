import { symlink, stat, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import type { ContextText } from "../../domain/context-text.js";
import { fileContextStore } from "./file-context-store.js";

it("appends each entry to its layer and keeps provenance in the organization", async () => {
  const root = await mkdtemp(join(tmpdir(), "aiorg-context-"));
  try {
    const owner = join(root, "owner");
    const organization = join(root, "org");
    const store = fileContextStore({ owner, organization });
    const text = "first\nsecond" as ContextText;
    const org = await store.append({
      heading: "Decision q (2026-12-14T00:00:00.000Z)",
      text,
      layer: "purpose-context",
      owner: "organization",
      request: "compare\noptions",
      question: "which?",
      judgment: "A",
      reason: "fast",
    });
    expect(org.location).toBe(join(organization, "purpose-context.md"));
    expect((await stat(organization)).mode & 0o777).toBe(0o755);
    expect((await stat(org.location)).mode & 0o777).toBe(0o644);
    const document = await readFile(org.location, "utf8");
    expect(document).toBe(org.appended);
    expect(document).toContain("## Decision q (2026-12-14T00:00:00.000Z)\n\n");
    expect(document).toContain("- 依頼: compare options\n");
    expect(document).toContain("- 判断が要ったこと: which?\n");
    expect(document).toContain("- 判断: A\n");
    expect(document).toContain("- 理由: fast\n");
    const general = {
      owner: "owner",
      layer: "universal-way-of-thinking",
      addedAt: new Date("2026-12-15T00:00:00Z"),
      text,
    } as const;
    const first = await store.append(general);
    expect(first.location).toBe(join(owner, "universal-way-of-thinking.md"));
    const external = join(root, "private");
    await symlink(external, join(owner, "situational-way-of-thinking.md"));
    await expect(
      store.append({ ...general, layer: "situational-way-of-thinking" }),
    ).rejects.toThrow();
    await expect(stat(external)).rejects.toMatchObject({ code: "ENOENT" });
    const second = await store.append({ ...general, text: "third" as ContextText });
    const contents = await readFile(first.location, "utf8");
    expect(contents).toBe(first.appended + second.appended);
    expect(first.appended).toBe("## 2026-12-15T00:00:00.000Z\n\nfirst\nsecond\n\n");
    expect(second.appended).toBe("## 2026-12-15T00:00:00.000Z\n\nthird\n\n");
    expect(contents).not.toContain("q");
    expect(contents).not.toContain("2026-12-14T00:00:00.000Z");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
