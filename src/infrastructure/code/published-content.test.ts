import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  SECRET_MIN_LENGTH,
  findInPushedLog,
  findInText,
  parseTermList,
  readForbiddenContent,
} from "./published-content.js";
import type { BusinessTermsCheck } from "../config/read-config.js";

const sha = "0123456789abcdef0123456789abcdef01234567";
const log = [
  `commit ${sha}`,
  "    [docs] Mention Zorblax Unit",
  "    ",
  "    - see the plan",
  "",
  "diff --git a/docs/a.md b/docs/a.md",
  "index 1111111..2222222 100644",
  "--- a/docs/a.md",
  "+++ b/docs/a.md",
  "@@ -3,0 +4,2 @@",
  "+first added line",
  "+second line names zorblax unit",
  "@@ -9 +11 @@",
  "-removed line with Zorblax Unit is already public",
  "+++ an added line that looks like a header with ZORBLAX UNIT",
  "diff --git a/notes/Zorblax Unit.txt b/notes/Zorblax Unit.txt",
  "new file mode 100644",
  "--- /dev/null",
  "+++ b/notes/Zorblax Unit.txt",
  "@@ -0,0 +1 @@",
  "+token sk-secret-value-123",
  "",
].join("\n");

describe("parseTermList", () => {
  it("reads one term per line like the pre-push check", () => {
    expect(parseTermList("# comment\r\n  Zorblax Unit \n\n#x\nfoo\r\n")).toEqual([
      "Zorblax Unit",
      "foo",
    ]);
  });

  it("reads no terms from a list of only comments and blank lines", () => {
    expect(parseTermList("# only\n\n   \n")).toEqual([]);
  });
});

describe("findInPushedLog", () => {
  const forbidden = { terms: ["Zorblax Unit"], secrets: ["sk-secret-value-123"] };
  const short = sha.slice(0, 12);

  it("names the commit message, the paths and the added lines, never the removed ones", () => {
    expect(findInPushedLog(log, forbidden)).toEqual([
      { what: "business-term", where: `commit ${short} message` },
      { what: "business-term", where: `commit ${short} docs/a.md:5` },
      { what: "business-term", where: `commit ${short} docs/a.md:11` },
      { what: "business-term", where: `commit ${short} path` },
      { what: "secret", where: `commit ${short} notes/Zorblax Unit.txt:1` },
    ]);
  });

  it("finds nothing when the list is empty and no secret appears", () => {
    expect(findInPushedLog(log, { terms: [], secrets: ["not-in-the-log"] })).toEqual([]);
  });

  it("ignores secrets too short to tell from ordinary text", () => {
    const short7 = "x".repeat(SECRET_MIN_LENGTH - 1);
    const long8 = "y".repeat(SECRET_MIN_LENGTH);
    const text = `commit ${sha}\n    ${short7} ${long8}\n`;
    expect(findInPushedLog(text, { terms: [], secrets: [short7, long8] })).toEqual([
      { what: "secret", where: `commit ${short} message` },
    ]);
  });
});

describe("readForbiddenContent", () => {
  const dir = mkdtempSync(join(tmpdir(), "terms-"));
  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("reads the terms each time and keeps the secrets", async () => {
    const file = join(dir, "terms");
    writeFileSync(file, "zorblax\n", { mode: 0o600 });
    const read = readForbiddenContent({ kind: "list", file }, ["secret-value"]);
    expect(await read()).toEqual({
      ok: true,
      value: { terms: ["zorblax"], secrets: ["secret-value"] },
    });
    writeFileSync(file, "zorblax\nquux\n");
    expect(await read()).toMatchObject({ ok: true, value: { terms: ["zorblax", "quux"] } });
  });

  it("refuses when no list is configured, the file is missing, others can read it, or it has no terms", async () => {
    const empty = join(dir, "empty");
    writeFileSync(empty, "# nothing\n", { mode: 0o600 });
    const shared = join(dir, "shared");
    writeFileSync(shared, "zorblax\n", { mode: 0o644 });
    chmodSync(shared, 0o644);
    const blank = join(dir, "blank");
    writeFileSync(blank, "", { mode: 0o600 });
    const checks: readonly BusinessTermsCheck[] = [
      { kind: "unconfigured" },
      ...[join(dir, "missing"), empty, blank, shared].map((file) => ({
        kind: "list" as const,
        file,
      })),
    ];
    for (const check of checks) {
      const read = await readForbiddenContent(check, [])();
      expect(read.ok).toBe(false);
      expect(JSON.stringify(read)).not.toContain("zorblax");
    }
  });

  it("looks for no terms but still for the secrets when the config turns the term check off", async () => {
    const read = await readForbiddenContent({ kind: "off" }, ["sk-secret-value-123"])();
    expect(read).toEqual({ ok: true, value: { terms: [], secrets: ["sk-secret-value-123"] } });
    if (!read.ok) return;
    expect(findInPushedLog(log, read.value)).toEqual([
      { what: "secret", where: `commit ${sha.slice(0, 12)} notes/Zorblax Unit.txt:1` },
    ]);
  });
});

describe("findInText", () => {
  it("names the field without repeating the text", () => {
    expect(
      findInText("Fix for ZORBLAX unit", "pull request title", {
        terms: ["zorblax unit"],
        secrets: [],
      }),
    ).toEqual([{ what: "business-term", where: "pull request title" }]);
  });

  it("finds nothing in clean text", () => {
    expect(
      findInText("Fix typo", "pull request body", { terms: ["zorblax"], secrets: [] }),
    ).toEqual([]);
  });
});
