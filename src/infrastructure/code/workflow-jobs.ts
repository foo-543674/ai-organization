import { isAlias, isMap, isScalar, parseAllDocuments, visit } from "yaml";

/**
 * Which lines of a changed workflow the check reads (ADR 0007 decision 8, the owner's choice B of
 * DR-0022): the whole file, or only the jobs (`jobs.<id>`) that hold a changed line.
 */
export type WorkflowReadScope =
  { readonly kind: "whole-file" } | { readonly kind: "lines"; readonly lines: ReadonlySet<number> };

const WHOLE_FILE: WorkflowReadScope = { kind: "whole-file" };

/**
 * Line breaks other than LF and CRLF (a bare CR, NEL, LS, PS). Git numbers lines by LF only, so
 * with these the changed line numbers could name other lines than the check splits.
 */
const OTHER_BREAK = new RegExp(`\r(?!\n)|[${String.fromCodePoint(0x85, 0x2028, 0x2029)}]`);

/** The offset each LF-separated line starts at; line n (1-based) starts at index n - 1. */
const lineStarts = (text: string): readonly number[] => {
  const starts = [0];
  for (let at = text.indexOf("\n"); at !== -1; at = text.indexOf("\n", at + 1)) starts.push(at + 1);
  return starts;
};

/** The 1-based line an offset is on. */
const lineOf = (starts: readonly number[], offset: number): number => {
  let low = 0;
  let high = starts.length - 1;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if ((starts[middle] ?? 0) <= offset) low = middle;
    else high = middle - 1;
  }
  return low + 1;
};

interface JobSpan {
  readonly first: number;
  /** Infinity when the job runs to the end of the file. */
  readonly last: number;
}

/** A region of the file: the index of a job's span, "top" outside every job, or "mixed". */
type Region = number | "top" | "mixed";

/**
 * Reads where each job starts and ends, or nothing when the file is not plainly one block mapping
 * with a block mapping under `jobs`: YAML errors or warnings, more or fewer than one document, a
 * flow mapping, a key that is not a plain or quoted scalar, a top-level key off column 0, job
 * keys not starting their lines or not in one column, or an alias whose anchor is in another job
 * or outside the jobs (changing that anchor changes the job that uses it).
 */
const readJobSpans = (
  content: string,
  starts: readonly number[],
): readonly JobSpan[] | undefined => {
  const documents = parseAllDocuments(content, { uniqueKeys: true, strict: true });
  const [document] = documents;
  if (documents.length !== 1 || document === undefined) return undefined;
  if (document.errors.length > 0 || document.warnings.length > 0) return undefined;
  const root = document.contents;
  if (!isMap(root) || root.flow === true) return undefined;
  const column = (offset: number) => offset - (starts[lineOf(starts, offset) - 1] ?? 0);
  for (const pair of root.items) {
    if (!isScalar(pair.key) || column(pair.key.range[0]) !== 0) return undefined;
  }
  const at = root.items.findIndex((pair) => isScalar(pair.key) && pair.key.value === "jobs");
  const jobs = root.items[at]?.value;
  if (!isMap(jobs) || jobs.flow === true) return undefined;
  const next = root.items[at + 1]?.key;
  const end = isScalar(next) ? lineOf(starts, next.range[0]) - 1 : Infinity;
  const firsts: number[] = [];
  let jobColumn: number | undefined;
  for (const pair of jobs.items) {
    const key = pair.key;
    if (!isScalar(key) || typeof key.value !== "string") return undefined;
    const offset = key.range[0];
    const line = lineOf(starts, offset);
    const indent = content.slice(starts[line - 1] ?? 0, offset);
    if (!/^ +$/.test(indent) || (jobColumn !== undefined && indent.length !== jobColumn))
      return undefined;
    jobColumn = indent.length;
    firsts.push(line);
  }
  const spans = firsts.map((first, index) => ({
    first,
    last: index + 1 < firsts.length ? (firsts[index + 1] ?? first) - 1 : end,
  }));
  const regionOf = (line: number): Region => {
    const index = spans.findIndex((span) => line >= span.first && line <= span.last);
    return index === -1 ? "top" : index;
  };
  const regionOfRange = (range: readonly [number, number, number]): Region => {
    const first = regionOf(lineOf(starts, range[0]));
    const last = regionOf(lineOf(starts, Math.max(range[0], range[1] - 1)));
    return first === last ? first : "mixed";
  };
  const anchors = new Map<string, Region>();
  const aliases: { readonly source: string; readonly region: Region }[] = [];
  /** Anchors defined twice: which one an alias means depends on order. The file is read whole. */
  const redefined: string[] = [];
  visit(document, {
    Node: (_, node) => {
      if (node.range == null) return;
      if (isAlias(node)) aliases.push({ source: node.source, region: regionOfRange(node.range) });
      else if (node.anchor !== undefined) {
        if (anchors.has(node.anchor)) redefined.push(node.anchor);
        anchors.set(node.anchor, regionOfRange(node.range));
      }
    },
  });
  if (redefined.length > 0) return undefined;
  for (const alias of aliases) {
    const anchor = anchors.get(alias.source);
    if (anchor === undefined || anchor === "mixed" || anchor !== alias.region) return undefined;
  }
  return spans;
};

/**
 * The lines to read in a workflow whose `changed` lines (1-based, as git numbers them by LF) a push
 * changes: every line of each job that holds a changed line. When a job's key line changed, the
 * job before it too: a key put (or renamed) inside a job takes the rest of that job's unchanged
 * lines (its `if`, say) away from it, and only the job before shows that loss (review F-0008).
 * The whole file when a changed line is outside every job (top-level keys such as `on`,
 * `permissions`, `env` and `defaults` apply to all jobs), when no line is named, or when the jobs
 * cannot be told apart (see readJobSpans, and line breaks git does not count).
 */
export const workflowReadScope = (
  content: string,
  changed: readonly number[],
): WorkflowReadScope => {
  if (changed.length === 0 || OTHER_BREAK.test(content)) return WHOLE_FILE;
  const starts = lineStarts(content);
  const spans = readJobSpans(content, starts);
  if (spans === undefined) return WHOLE_FILE;
  const touched = new Set<JobSpan>();
  for (const line of changed) {
    const index = spans.findIndex((each) => line >= each.first && line <= each.last);
    const span = spans[index];
    if (span === undefined) return WHOLE_FILE;
    touched.add(span);
    const before = spans[index - 1];
    if (line === span.first && before !== undefined) touched.add(before);
  }
  const lines = new Set<number>();
  for (const span of touched) {
    const last = Math.min(span.last, starts.length);
    for (let line = span.first; line <= last; line += 1) lines.add(line);
  }
  return { kind: "lines", lines };
};
