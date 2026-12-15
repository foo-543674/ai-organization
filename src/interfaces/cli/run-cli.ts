import { contextAddition } from "../../contract/context-additions.js";
import { raiseEscalationResponse } from "../../contract/escalations.js";
import { constants } from "node:fs";
import { lstat, open, type FileHandle } from "node:fs/promises";
import { basename, dirname, isAbsolute, resolve } from "node:path";
import { errorResponse, workBoardTask, type WorkBoardTask } from "../../contract/work-board.js";

export const EXIT_OK = 0;
export const EXIT_REFUSED = 1;
export const EXIT_USAGE = 2;

export interface CliDeps {
  readonly argv: readonly string[];
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly post: (path: string, body: unknown) => Promise<{ status: number; json: unknown }>;
  readonly readTextFile: (path: string) => Promise<string>;
  readonly out: (line: string) => void;
  readonly err: (line: string) => void;
}

export const USAGE = [
  "usage: aiorg claim  [--task <id>]",
  "       aiorg escalate [--task <id>] --question <text>",
  "       aiorg report [--task <id>] (--artifact <text> | --artifact-file <path>)",
  "       aiorg context add --layer <id> (--text <t> | --text-file <path>) [--escalation <id>]",
  "",
  "Defaults come from AIORG_TASK_ID, AIORG_ESCALATION_ID, and AIORG_API_SOCKET.",
].join("\n");

type TextSource = { readonly text: string } | { readonly file: string };

type Command =
  | {
      readonly kind: "context";
      readonly escalationId: string;
      readonly layer: string;
      readonly source: TextSource;
    }
  | { readonly kind: "claim"; readonly taskId: string }
  | {
      readonly kind: "escalate";
      readonly taskId: string;
      readonly question: string;
    }
  | {
      readonly kind: "report";
      readonly taskId: string;
      readonly source: TextSource;
    };

type Parsed =
  | { readonly ok: true; readonly command: Command }
  | { readonly ok: false; readonly message: string };

const OPTION_NAMES = [
  "task",
  "artifact",
  "artifact-file",
  "question",
  "layer",
  "text",
  "text-file",
  "escalation",
] as const;
type OptionName = (typeof OPTION_NAMES)[number];

interface SplitArgs {
  readonly values: Readonly<Partial<Record<OptionName, string>>>;
  readonly positionals: readonly string[];
}

const isOptionName = (name: string): name is OptionName =>
  (OPTION_NAMES as readonly string[]).includes(name);

/** Splits argv into `--name value` / `--name=value` options and positional words. */
const splitArgs = (
  argv: readonly string[],
):
  | { readonly ok: true; readonly args: SplitArgs }
  | { readonly ok: false; readonly message: string } => {
  const values: Partial<Record<OptionName, string>> = {};
  const positionals: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? "";
    if (!arg.startsWith("--")) {
      positionals.push(arg);
      continue;
    }
    const eq = arg.indexOf("=");
    const name = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
    if (!isOptionName(name)) return { ok: false, message: `unknown option: --${name}` };
    if (values[name] !== undefined) return { ok: false, message: `--${name} given twice` };
    const value = eq === -1 ? argv[(i += 1)] : arg.slice(eq + 1);
    if (value === undefined) return { ok: false, message: `--${name} needs a value` };
    values[name] = value;
  }
  return { ok: true, args: { values, positionals } };
};

const parseCommand = (deps: CliDeps): Parsed => {
  const split = splitArgs(deps.argv);
  if (!split.ok) return split;
  const parsed = split.args;
  const { values, positionals } = parsed;
  const taskId = values.task ?? deps.env["AIORG_TASK_ID"];
  const [name, action] = positionals;
  if (name === "context") {
    if (
      action !== "add" ||
      positionals.length !== 2 ||
      values.task !== undefined ||
      values.question !== undefined ||
      values.artifact !== undefined ||
      values["artifact-file"] !== undefined
    ) {
      return { ok: false, message: "expected context add with context options" };
    }
    const escalationId = values.escalation ?? deps.env["AIORG_ESCALATION_ID"];
    if (escalationId === undefined || escalationId === "") {
      return { ok: false, message: "escalation id is missing" };
    }
    const { layer, text } = values;
    if (layer === undefined || layer === "") return { ok: false, message: "give --layer" };
    const file = values["text-file"];
    const command = { kind: "context", escalationId, layer } as const;
    if (text !== undefined && file === undefined) {
      return { ok: true, command: { ...command, source: { text } } };
    }
    if (text === undefined && file !== undefined) {
      return { ok: true, command: { ...command, source: { file } } };
    }
    return { ok: false, message: "give either --text or --text-file" };
  }
  if (
    values.layer !== undefined ||
    values.text !== undefined ||
    values["text-file"] !== undefined ||
    values.escalation !== undefined
  ) {
    return { ok: false, message: "context options require context add" };
  }
  if (positionals.length !== 1) return { ok: false, message: "give exactly one command" };
  if (taskId === undefined || taskId === "") return { ok: false, message: "task id is missing" };
  if (name === "escalate") {
    const { question } = values;
    if (
      question === undefined ||
      values.artifact !== undefined ||
      values["artifact-file"] !== undefined
    ) {
      return { ok: false, message: "give --question for escalate" };
    }
    return { ok: true, command: { kind: "escalate", taskId, question } };
  }
  if (values.question !== undefined) return { ok: false, message: "--question requires escalate" };
  if (name === "claim") return { ok: true, command: { kind: "claim", taskId } };
  if (name !== "report") return { ok: false, message: `unknown command: ${name ?? ""}` };
  const text = values.artifact;
  const file = values["artifact-file"];
  if (text !== undefined && file === undefined) {
    return { ok: true, command: { kind: "report", taskId, source: { text } } };
  }
  if (text === undefined && file !== undefined) {
    return { ok: true, command: { kind: "report", taskId, source: { file } } };
  }
  return { ok: false, message: "give either --artifact or --artifact-file" };
};

const describeTask = (task: WorkBoardTask): string =>
  task.state === "unclaimed"
    ? `${task.id} unclaimed`
    : `${task.id} ${task.state} by ${task.claimedBy}`;

const post = async (
  deps: CliDeps,
  socketPath: string,
  path: string,
  body: unknown,
  kind: Command["kind"],
): Promise<number> => {
  let response;
  try {
    response = await deps.post(path, body);
  } catch (cause) {
    deps.err(
      `aiorg: cannot reach ${socketPath}: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
    return EXIT_REFUSED;
  }
  const { json } = response;
  if (response.status < 200 || response.status >= 300) {
    const refused = errorResponse.safeParse(json);
    deps.err(
      refused.success
        ? `aiorg: refused (${refused.data.error.code}): ${refused.data.error.message}`
        : `aiorg: refused with HTTP ${String(response.status)}`,
    );
    return EXIT_REFUSED;
  }
  if (kind === "context") {
    const added = contextAddition.safeParse(json);
    if (!added.success) {
      deps.err("aiorg: the server answered in an unexpected shape");
      return EXIT_REFUSED;
    }
    deps.out(added.data.id);
    return EXIT_OK;
  }
  if (kind === "escalate") {
    const raised = raiseEscalationResponse.safeParse(json);
    if (!raised.success) {
      deps.err("aiorg: the server answered in an unexpected shape");
      return EXIT_REFUSED;
    }
    deps.out(raised.data.escalationId);
    return EXIT_OK;
  }
  const task = workBoardTask.safeParse(json);
  if (!task.success) {
    deps.err("aiorg: the server answered in an unexpected shape");
    return EXIT_REFUSED;
  }
  deps.out(describeTask(task.data));
  return EXIT_OK;
};

/** Lets an agent claim, escalate, report or add context through the app's HTTP API. */
export const runCli = async (deps: CliDeps): Promise<number> => {
  const parsed = parseCommand(deps);
  if (!parsed.ok) {
    deps.err(`aiorg: ${parsed.message}\n${USAGE}`);
    return EXIT_USAGE;
  }
  const socketPath = deps.env["AIORG_API_SOCKET"];
  if (socketPath === undefined || socketPath === "") {
    deps.err("aiorg: AIORG_API_SOCKET is not set");
    return EXIT_USAGE;
  }
  const { command } = parsed;
  const taskPath = (id: string) => `/api/tasks/${encodeURIComponent(id)}`;
  if (command.kind === "escalate") {
    const body = { question: command.question };
    return post(deps, socketPath, `${taskPath(command.taskId)}/escalations`, body, command.kind);
  }
  if (command.kind === "claim") {
    const body = {};
    return post(deps, socketPath, `${taskPath(command.taskId)}/claim`, body, command.kind);
  }
  let text: string;
  if ("text" in command.source) {
    text = command.source.text;
  } else {
    try {
      text = await deps.readTextFile(command.source.file);
    } catch (cause) {
      deps.err(
        `aiorg: cannot read ${command.source.file}: ${cause instanceof Error ? cause.message : String(cause)}`,
      );
      return EXIT_USAGE;
    }
  }
  if (command.kind === "context") {
    const path = `/api/escalations/${encodeURIComponent(command.escalationId)}/context`;
    const body = { layer: command.layer, text };
    return post(deps, socketPath, path, body, command.kind);
  }
  const body = { artifact: text };
  return post(deps, socketPath, `${taskPath(command.taskId)}/report`, body, command.kind);
};

/** Upper bound for a text file; the server's own limits on the text are far below it. */
export const TEXT_FILE_MAX_BYTES = 1024 * 1024;

const ownUid = (): number | undefined => process.geteuid?.();

/** HOME must be the run's private home: a real directory of this user with mode 0700. */
const privateHome = async (home: string | undefined): Promise<string> => {
  if (home === undefined || !isAbsolute(home)) throw new Error("HOME is not an absolute path");
  const info = await lstat(home);
  if (!info.isDirectory() || info.uid !== ownUid() || (info.mode & 0o777) !== 0o700) {
    throw new Error("HOME is not a private directory of this user");
  }
  return resolve(home);
};

/** Reads at most `limit + 1` bytes, so a file that grows or reports no size cannot pass. */
const readCapped = async (handle: FileHandle, limit: number): Promise<Buffer> => {
  const buffer = Buffer.alloc(limit + 1);
  let filled = 0;
  for (;;) {
    const { bytesRead } = await handle.read(buffer, filled, buffer.length - filled, null);
    if (bytesRead === 0) return buffer.subarray(0, filled);
    filled += bytesRead;
    if (filled > limit) throw new Error(`larger than ${String(limit)} bytes`);
  }
};

/**
 * Reads a text file the agent wrote for aiorg. aiorg runs as the agent's own OS user and the
 * server never opens agent-supplied paths, so the OS already keeps other agents' and the server's
 * files out. On top of that, only a regular, non-hidden file of this user directly in the run's
 * private home is read: files the agent may read but did not write for this purpose (its own
 * processes' procfs entries with its token, the contexts, dotfiles of the agent CLI) are refused.
 * The open does not follow a final symlink and does not block, so a FIFO cannot hang the run.
 */
export const readFileInHome =
  (home: string | undefined) =>
  async (path: string): Promise<string> => {
    const dir = await privateHome(home);
    const file = resolve(path);
    if (dirname(file) !== dir || basename(file).startsWith(".")) {
      throw new Error("only a non-hidden file directly in HOME can be read");
    }
    const flags = constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW;
    const handle = await open(file, flags);
    try {
      const info = await handle.stat();
      if (!info.isFile()) throw new Error("not a regular file");
      if (info.uid !== ownUid()) throw new Error("not a file of this user");
      return (await readCapped(handle, TEXT_FILE_MAX_BYTES)).toString("utf8");
    } finally {
      await handle.close();
    }
  };
