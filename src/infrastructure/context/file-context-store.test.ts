import { mkdtemp, readFile, rm } from "node:fs/promises";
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
    const entry = {
      heading: "Decision q (2026-12-14T00:00:00.000Z)",
      text: "first\nsecond" as ContextText,
    };
    const orgPath = await store.append({
      ...entry,
      layer: "purpose-context",
      owner: "organization",
      request: "compare\noptions",
      question: "which?",
      judgment: "A",
      reason: "fast",
    });
    expect(orgPath).toBe(join(organization, "purpose-context.md"));
    const document = await readFile(orgPath, "utf8");
    expect(document).toContain("- 依頼: compare options\n");
    expect(document).toContain("- 判断が要ったこと: which?\n");
    expect(document).toContain("- 判断: A\n");
    expect(document).toContain("- 理由: fast\n");
    const general = { ...entry, owner: "owner", layer: "universal-way-of-thinking" } as const;
    const path = await store.append(general);
    expect(path).toBe(join(owner, "universal-way-of-thinking.md"));
    await store.append({ ...general, text: "third" as ContextText });
    const heading = `## ${entry.heading}\n\n`;
    expect(await readFile(path, "utf8")).toBe(`${heading}first\nsecond\n\n${heading}third\n\n`);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
