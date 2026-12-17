import { readPrivateFile } from "../config/read-private-file.js";
import type { BusinessTermsCheck } from "../config/read-config.js";
import type {
  ContentFinding,
  WorkflowFinding,
  WorkflowTerm,
} from "../../application/code-publication.js";
import { err, ok, type Result } from "../../domain/result.js";
import type { ChangedFile } from "./task-worktrees.js";
import { workflowReadScope } from "./workflow-jobs.js";

/**
 * What the server looks for in everything a push or a pull request would make public (ADR 0007,
 * DR-0019): the owner's business terms, and the values of the box's secrets that agents can see.
 */
export interface ForbiddenContent {
  /** Business terms, matched case-insensitively. */
  readonly terms: readonly string[];
  /** Secret values, matched exactly. */
  readonly secrets: readonly string[];
}

/** Secrets shorter than this are not looked for: they would match ordinary text. */
export const SECRET_MIN_LENGTH = 8;

/**
 * Reads the business-term list the same way scripts/push/check-business-terms does: one term per
 * line, CR dropped, trimmed, blank lines and lines starting with # skipped.
 */
export const parseTermList = (text: string): readonly string[] =>
  text
    .replace(/\r/g, "")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#"));

/**
 * Reads the term list from its file at each call, so a changed list applies at once. A missing,
 * unreadable or empty list is a refusal, never "nothing to look for" (DR-0019: in the box the
 * list is required). Only a config that turns the term check off explicitly looks for no terms
 * (owner, 2026-12-17); the secrets are looked for either way.
 */
export const readForbiddenContent =
  (
    businessTerms: BusinessTermsCheck,
    secrets: readonly string[],
    agentOwned: (uid: number) => boolean = () => false,
  ) =>
  async (): Promise<Result<ForbiddenContent, string>> => {
    if (businessTerms.kind === "off") return ok({ terms: [], secrets });
    if (businessTerms.kind === "unconfigured")
      return err("no business-term list is configured (codeRepository.publish.businessTermsFile)");
    // Agents run in the same box: a list they could read would hand them the terms (DR-0019).
    const text = await readPrivateFile(businessTerms.file, agentOwned);
    if (!text.ok) return err(`the business-term list cannot be read (${text.error})`);
    const terms = parseTermList(text.value);
    if (terms.length === 0) return err("the business-term list has no terms");
    return ok({ terms, secrets });
  };

const findingsIn = (
  text: string,
  where: string,
  forbidden: ForbiddenContent,
  lowered: readonly string[],
): ContentFinding[] => {
  const found: ContentFinding[] = [];
  const lower = text.toLowerCase();
  if (lowered.some((term) => lower.includes(term))) found.push({ what: "business-term", where });
  if (forbidden.secrets.some((secret) => text.includes(secret)))
    found.push({ what: "secret", where });
  return found;
};

const prepared = (forbidden: ForbiddenContent) => ({
  forbidden: {
    terms: forbidden.terms,
    secrets: forbidden.secrets.filter((secret) => secret.length >= SECRET_MIN_LENGTH),
  },
  lowered: forbidden.terms.map((term) => term.toLowerCase()),
});

/** Finds forbidden content in one text that is published as a whole (a pull request field). */
export const findInText = (
  text: string,
  where: string,
  forbidden: ForbiddenContent,
): readonly ContentFinding[] => {
  const ready = prepared(forbidden);
  return findingsIn(text, where, ready.forbidden, ready.lowered);
};

const HUNK = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

/**
 * Finds forbidden content in the `git log -p` of a push (task-worktrees' changesToPush): commit
 * messages, the paths of changed files, and every added line. Removed lines are already public
 * on the branch the task started from, so they are not looked at. Locations name the commit,
 * and the file and line in that commit; the text itself is never repeated.
 */
export const findInPushedLog = (
  log: string,
  forbidden: ForbiddenContent,
): readonly ContentFinding[] => {
  const ready = prepared(forbidden);
  const found: ContentFinding[] = [];
  let commit = "";
  let file = "";
  let line = 0;
  // Where in the log the line is: a commit's message, a file's header, or a file's hunks. Every
  // patch line starts with +, -, \ or @@ (no context lines), so the markers below cannot be
  // content: commit lines start at column 0 and message lines are indented.
  let part: "message" | "header" | "hunks" = "message";
  for (const text of log.split("\n")) {
    const at = (where: string) => {
      for (const finding of findingsIn(text, where, ready.forbidden, ready.lowered)) {
        if (!found.some((seen) => seen.what === finding.what && seen.where === finding.where))
          found.push(finding);
      }
    };
    if (text.startsWith("commit ")) {
      commit = text.slice("commit ".length, "commit ".length + 12);
      file = "";
      part = "message";
      continue;
    }
    if (text.startsWith("diff --git ")) {
      part = "header";
      file = "";
      at(`commit ${commit} path`);
      continue;
    }
    if (part === "message") {
      at(`commit ${commit} message`);
      continue;
    }
    const hunk = HUNK.exec(text);
    if (hunk !== null) {
      part = "hunks";
      line = Number(hunk[1]);
      continue;
    }
    if (part === "header") {
      if (text.startsWith("+++ ")) {
        // A path git still quotes (with a quote, a backslash or a control character) is shown
        // without the quotes; its escapes stay (a term spelled with those characters is missed).
        const path = text.slice(4);
        const bare = path.startsWith('"') && path.endsWith('"') ? path.slice(1, -1) : path;
        file = bare.startsWith("b/") ? bare.slice(2) : bare;
        at(`commit ${commit} path`);
      }
      continue;
    }
    if (text.startsWith("+")) {
      at(`commit ${commit} ${file}:${String(line)}`);
      line += 1;
    }
  }
  return found;
};

/**
 * Whether GitHub may run the file as (part of) a workflow: anything under .github/workflows or
 * .github/actions, the .github path itself (a symlink there could redirect both), and any
 * action.yml / action.yaml (a workflow can use a local action from any directory). Compared
 * without case, to err on the side of asking (ADR 0007).
 */
export const isWorkflowPath = (path: string): boolean => {
  const lower = path.toLowerCase();
  const name = lower.slice(lower.lastIndexOf("/") + 1);
  return (
    lower === ".github" ||
    [".github/workflows", ".github/actions"].some(
      (dir) => lower === dir || lower.startsWith(`${dir}/`),
    ) ||
    name === "action.yml" ||
    name === "action.yaml"
  );
};

/**
 * Whether pushing a change of the path takes a token with `workflows: write`: GitHub asks for it
 * for workflow files. `.github` itself is included (a symlink there could stand for the directory).
 * NOTE: GitHub's exact rule (e.g. for symlinks) is not observed; erring towards asking only costs a
 * refused push on an App without that permission.
 */
export const needsWorkflowsPermission = (path: string): boolean => {
  const lower = path.toLowerCase();
  return (
    lower === ".github" || lower === ".github/workflows" || lower.startsWith(".github/workflows/")
  );
};

/**
 * Each term is looked for as plain text, without case, anywhere in a line, comments included: a
 * needless question to the owner is preferred to a missed one (the owner's decision of
 * 2026-12-17). GitHub's expressions ignore case (`${{ SECRETS.X }}` works), and YAML double-quoted
 * escapes (`\x65`, `\u` and four hex digits, a backslash ending a line), tags and other encodings
 * could spell a term without writing it, so those count as well.
 */
const WORKFLOW_TERMS: readonly (readonly [WorkflowTerm, RegExp])[] = [
  ["secrets", /secrets/i],
  ["id-token", /id-token/i],
  ["environment", /environment/i],
  ["write", /write/i],
  // Escapes, a backslash ending the line (it joins lines in a double-quoted scalar), tags
  // (`!!binary`, a %TAG handle `!e!`, verbatim `!<...>`) and directives (`%TAG`).
  ["yaml-escape", /\\(?:[xuU]|$)|![\w-]*!|!<|^\s*%/],
  // NUL (U+0000) or U+FFFD, which stands for bytes that are not UTF-8 (UTF-16 or UTF-32 files).
  ["encoding", new RegExp(`[${String.fromCodePoint(0x0, 0xfffd)}]`)],
];

/**
 * Every line break YAML (or a YAML library) may honor, not only LF: CRLF, CR, NEL (U+0085), LS
 * (U+2028) and PS (U+2029). A backslash before a bare CR would otherwise join two lines unseen.
 */
const LINE_BREAK = new RegExp(`\r\n|[\n\r${String.fromCodePoint(0x85, 0x2028, 0x2029)}]`);

/** U+0131, dotless i. */
const DOTLESS_I = new RegExp(String.fromCodePoint(0x131), "g");

/**
 * The line as compared: compatibility forms folded (NFKC turns U+017F long s into s and the
 * Kelvin sign into K), and dotless i as i, since GitHub may upper-case both to ASCII.
 */
const comparable = (line: string): string => line.normalize("NFKC").replace(DOTLESS_I, "i");

/** How much of a line a finding quotes. */
export const WORKFLOW_LINE_MAX = 160;

/** A workflow GitHub runs: a YAML file directly in .github/workflows (compared without case). */
const WORKFLOW_FILE = /^\.github\/workflows\/[^/]+\.ya?ml$/i;

/** Terms that spell something without writing it; with one anywhere, the jobs cannot be trusted. */
const HIDING_TERMS: ReadonlySet<WorkflowTerm> = new Set(["yaml-escape", "encoding"]);

/**
 * Finds what in the changed workflow and action files of a push may reach the Organization's
 * secrets (ADR 0007 decision 8, the owner's choice B of DR-0022). In a workflow it reads the
 * jobs that hold a changed line, whole: a changed line elsewhere in a job that gets secrets still
 * runs with them. It reads the whole file when a changed line is outside every job (`on`,
 * `permissions`, `env` and `defaults` at the top apply to every job), for a new file, for an
 * action (no jobs), when YAML escapes, tags or other encodings appear anywhere, and when the jobs
 * cannot be told apart (workflow-jobs.ts).
 */
export const findWorkflowSecretUse = (files: readonly ChangedFile[]): readonly WorkflowFinding[] =>
  files.flatMap((file): WorkflowFinding[] => {
    if (!isWorkflowPath(file.path)) return [];
    if (file.kind === "not-a-file") return [{ kind: "not-a-file", path: file.path }];
    const found = file.content.split(LINE_BREAK).flatMap((line, index) =>
      WORKFLOW_TERMS.filter(([, pattern]) => pattern.test(comparable(line))).map(([term]) => ({
        kind: "term" as const,
        path: file.path,
        line: index + 1,
        term,
        text: line.trim().slice(0, WORKFLOW_LINE_MAX),
      })),
    );
    if (
      file.changed.kind === "new-file" ||
      !WORKFLOW_FILE.test(file.path) ||
      found.some((finding) => HIDING_TERMS.has(finding.term))
    )
      return found;
    const scope = workflowReadScope(file.content, file.changed.lines);
    return scope.kind === "whole-file"
      ? found
      : found.filter((finding) => scope.lines.has(finding.line));
  });
