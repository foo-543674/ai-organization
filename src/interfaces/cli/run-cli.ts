import { contextAddition } from "../../contract/context-additions.js";
import { raiseEscalationResponse } from "../../contract/escalations.js";
import { readFile } from "node:fs/promises";
import { errorResponse, workBoardTask, type WorkBoardTask } from "../../contract/work-board.js";

export const EXIT_OK = 0;
export const EXIT_REFUSED = 1;
export const EXIT_USAGE = 2;

export interface CliDeps {
  readonly argv: readonly string[];
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly fetch: typeof fetch;
  readonly readTextFile: (path: string) => Promise<string>;
  readonly out: (line: string) => void;
  readonly err: (line: string) => void;
}

export const USAGE = [
  "usage: aiorg claim  [--task <id>] [--agent <id>]",
  "       aiorg escalate [--task <id>] [--agent <id>] --question <text>",
  "       aiorg report [--task <id>] [--agent <id>] (--artifact <text> | --artifact-file <path>)",
  "       aiorg context add --layer <id> (--text <t> | --text-file <path>) [--escalation <id>]",
  "",
  "Defaults come from AIORG_TASK_ID, AIORG_ESCALATION_ID, AIORG_AGENT_ID and AIORG_API_URL.",
].join("\n");

type TextSource = { readonly text: string } | { readonly file: string };

type Command =
  | {
      readonly kind: "context";
      readonly escalationId: string;
      readonly agentId: string;
      readonly layer: string;
      readonly source: TextSource;
    }
  | { readonly kind: "claim"; readonly taskId: string; readonly agentId: string }
  | {
      readonly kind: "escalate";
      readonly taskId: string;
      readonly agentId: string;
      readonly question: string;
    }
  | {
      readonly kind: "report";
      readonly taskId: string;
      readonly agentId: string;
      readonly source: TextSource;
    };

type Parsed =
  | { readonly ok: true; readonly command: Command }
  | { readonly ok: false; readonly message: string };

const OPTION_NAMES = [
  "task",
  "agent",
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
  const agentId = values.agent ?? deps.env["AIORG_AGENT_ID"];
  if (agentId === undefined || agentId === "") return { ok: false, message: "agent id is missing" };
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
    const command = { kind: "context", agentId, escalationId, layer } as const;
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
    return { ok: true, command: { kind: "escalate", taskId, agentId, question } };
  }
  if (values.question !== undefined) return { ok: false, message: "--question requires escalate" };
  if (name === "claim") return { ok: true, command: { kind: "claim", taskId, agentId } };
  if (name !== "report") return { ok: false, message: `unknown command: ${name ?? ""}` };
  const text = values.artifact;
  const file = values["artifact-file"];
  if (text !== undefined && file === undefined) {
    return { ok: true, command: { kind: "report", taskId, agentId, source: { text } } };
  }
  if (text === undefined && file !== undefined) {
    return { ok: true, command: { kind: "report", taskId, agentId, source: { file } } };
  }
  return { ok: false, message: "give either --artifact or --artifact-file" };
};

const describeTask = (task: WorkBoardTask): string =>
  task.state === "unclaimed"
    ? `${task.id} unclaimed`
    : `${task.id} ${task.state} by ${task.claimedBy}`;

const post = async (
  deps: CliDeps,
  apiUrl: string,
  path: string,
  body: unknown,
  kind: Command["kind"],
): Promise<number> => {
  let response: Response;
  try {
    response = await deps.fetch(new URL(path, apiUrl), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  } catch (cause) {
    deps.err(
      `aiorg: cannot reach ${apiUrl}: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
    return EXIT_REFUSED;
  }
  const json: unknown = await response.json().catch(() => undefined);
  if (!response.ok) {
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
  const apiUrl = deps.env["AIORG_API_URL"];
  if (apiUrl === undefined || apiUrl === "") {
    deps.err("aiorg: AIORG_API_URL is not set");
    return EXIT_USAGE;
  }
  const { command } = parsed;
  const taskPath = (id: string) => `/api/tasks/${encodeURIComponent(id)}`;
  if (command.kind === "escalate") {
    const body = { agentId: command.agentId, question: command.question };
    return post(deps, apiUrl, `${taskPath(command.taskId)}/escalations`, body, command.kind);
  }
  if (command.kind === "claim") {
    const body = { agentId: command.agentId };
    return post(deps, apiUrl, `${taskPath(command.taskId)}/claim`, body, command.kind);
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
    const body = { agentId: command.agentId, layer: command.layer, text };
    return post(deps, apiUrl, path, body, command.kind);
  }
  const body = { agentId: command.agentId, artifact: text };
  return post(deps, apiUrl, `${taskPath(command.taskId)}/report`, body, command.kind);
};

export const readUtf8File = (path: string): Promise<string> => readFile(path, "utf8");
