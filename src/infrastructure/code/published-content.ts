import { readPrivateFile } from "../config/read-private-file.js";
import type { BusinessTermsCheck } from "../config/read-config.js";
import type { ContentFinding } from "../../application/code-publication.js";
import { err, ok, type Result } from "../../domain/result.js";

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
