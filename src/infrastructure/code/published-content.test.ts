import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  SECRET_MIN_LENGTH,
  WORKFLOW_LINE_MAX,
  findInPushedLog,
  findInText,
  findWorkflowSecretUse,
  isWorkflowPath,
  parseTermList,
  readForbiddenContent,
} from "./published-content.js";

const file = (path: string, content: string) => ({ kind: "file" as const, path, content });

describe("isWorkflowPath", () => {
  it("selects workflows, actions, the .github path itself and action.yml anywhere", () => {
    for (const path of [
      ".github",
      ".github/workflows",
      ".github/workflows/ci.yml",
      ".github/workflows/sub/x.yaml",
      ".github/actions",
      ".github/actions/setup/action.yml",
      ".github/actions/setup/run.sh",
      ".GitHub/Workflows/ci.yml",
      "tools/deploy/action.yml",
      "action.yaml",
    ]) {
      expect(isWorkflowPath(path), path).toBe(true);
    }
  });

  it("leaves the rest of the repository and other .github files out", () => {
    for (const path of [
      "README.md",
      ".github/CODEOWNERS",
      ".github/dependabot.yml",
      ".github/workflows-notes.md",
      "docs/.github/workflows/ci.yml.md",
      "src/action.yml.ts",
    ]) {
      expect(isWorkflowPath(path), path).toBe(false);
    }
  });
});

describe("findWorkflowSecretUse", () => {
  const terms = (content: string, path = ".github/workflows/ci.yml") =>
    findWorkflowSecretUse([file(path, content)]).map((finding) =>
      finding.kind === "term" ? `${String(finding.line)} ${finding.term}` : finding.kind,
    );

  it("finds secrets in an expression, without case, and secrets: inherit", () => {
    expect(terms("run: echo ${{ secrets.TOKEN }}\n")).toEqual(["1 secrets"]);
    expect(terms("run: echo ${{ SECRETS.TOKEN }}\n")).toEqual(["1 secrets"]);
    expect(
      terms("jobs:\n  call:\n    uses: ./.github/workflows/r.yml\n    secrets: inherit\n"),
    ).toEqual(["4 secrets"]);
  });

  it("finds id-token, environment, and write or write-all permissions", () => {
    expect(terms("permissions:\n  id-token: write\n")).toEqual(["2 id-token", "2 write"]);
    expect(terms("permissions: write-all\n")).toEqual(["1 write"]);
    expect(terms("permissions: { contents: write }\n")).toEqual(["1 write"]);
    expect(terms("    environment: production\n")).toEqual(["1 environment"]);
  });

  it("counts a term in a comment too", () => {
    expect(terms("# no secrets here, honest\non: push\n")).toEqual(["1 secrets"]);
  });

  it("counts YAML escapes and tags that could spell a term without writing it", () => {
    expect(terms('run: "echo ${{ secr\\x65ts.T }}"\n')).toEqual(["1 yaml-escape"]);
    expect(terms('run: "echo ${{ secr\\u0065ts.T }}"\n')).toEqual(["1 yaml-escape"]);
    expect(terms('run: "echo ${{ secr\\\n  ets.T }}"\n')).toEqual(["1 yaml-escape"]);
    expect(terms("key: !!binary c2VjcmV0cw==\n")).toEqual(["1 yaml-escape"]);
  });

  it("splits lines at every YAML line break, so a backslash before CR, NEL, LS or PS counts (F-0001)", () => {
    for (const code of [0x0d, 0x85, 0x2028, 0x2029]) {
      const lineBreak = String.fromCodePoint(code);
      expect(terms(`run: "echo \${{ secr\\${lineBreak}ets.T }}"\n`), code.toString(16)).toEqual([
        "1 yaml-escape",
      ]);
    }
    expect(terms("a: 1\r\nb: ${{ secrets.X }}\r\n")).toEqual(["2 secrets"]);
  });

  it("counts other YAML tags, directives and encodings that could hide a term (F-0002)", () => {
    expect(terms("%TAG !e! tag:yaml.org,2002:\nkey: !e!binary c2VjcmV0cw==\n")).toEqual([
      "1 yaml-escape",
      "2 yaml-escape",
    ]);
    expect(terms("key: !<tag:yaml.org,2002:binary> c2VjcmV0cw==\n")).toEqual(["1 yaml-escape"]);
    const utf16 = Buffer.from("on: push\n", "utf16le").toString("utf8");
    expect(terms(utf16)).toContain("1 encoding");
    const undecodable = Buffer.from([0xff, 0xfe, 0x6f, 0x6e]).toString("utf8");
    expect(terms(undecodable)).toEqual(["1 encoding"]);
  });

  it("folds characters GitHub may upper-case to ASCII (long s, dotless i, Kelvin sign) (F-0002)", () => {
    const longS = String.fromCodePoint(0x17f);
    const dotlessI = String.fromCodePoint(0x131);
    expect(terms(`run: \${{ ${longS}ecrets.T }}\n`)).toEqual(["1 secrets"]);
    expect(terms(`permissions:\n  ${dotlessI}d-token: none\n`)).toEqual(["2 id-token"]);
  });

  it("leaves ordinary shell negation and comparison alone", () => {
    expect(terms("run: if ! test -f x; then exit 1; fi\nif: github.ref != 'main'\n")).toEqual([]);
  });

  it("finds nothing in a workflow that only reads", () => {
    expect(
      terms(
        "on: push\npermissions:\n  contents: read\njobs:\n  gates:\n    runs-on: ubuntu-latest\n    steps:\n      - run: ./dev check push\n",
      ),
    ).toEqual([]);
  });

  it("reads composite actions under .github/actions and action.yml elsewhere", () => {
    const content = "runs:\n  using: composite\n  steps:\n    - run: echo ${{ secrets.X }}\n";
    expect(terms(content, ".github/actions/deploy/action.yml")).toEqual(["4 secrets"]);
    expect(terms(content, "tools/deploy/action.yaml")).toEqual(["4 secrets"]);
  });

  it("ignores files outside workflows and actions", () => {
    expect(terms("uses ${{ secrets.X }}\n", "docs/ci.md")).toEqual([]);
  });

  it("names a symlink or a submodule in those directories without reading it", () => {
    expect(
      findWorkflowSecretUse([{ kind: "not-a-file", path: ".github/workflows/ci.yml" }]),
    ).toEqual([{ kind: "not-a-file", path: ".github/workflows/ci.yml" }]);
  });

  it("quotes the trimmed line, shortened", () => {
    const long = `  - run: echo \${{ secrets.T }} ${"x".repeat(400)}`;
    const [finding] = findWorkflowSecretUse([file(".github/workflows/a.yml", long)]);
    expect(finding).toMatchObject({ kind: "term", path: ".github/workflows/a.yml", line: 1 });
    expect(finding?.kind === "term" ? finding.text : "").toBe(
      long.trim().slice(0, WORKFLOW_LINE_MAX),
    );
  });
});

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
    const read = readForbiddenContent(file, ["secret-value"]);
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
    for (const file of [undefined, join(dir, "missing"), empty, shared]) {
      const read = await readForbiddenContent(file, [])();
      expect(read.ok).toBe(false);
      expect(JSON.stringify(read)).not.toContain("zorblax");
    }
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
