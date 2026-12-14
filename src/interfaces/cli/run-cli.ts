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
  "       aiorg report [--task <id>] [--agent <id>] (--artifact <text> | --artifact-file <path>)",
  "",
  "Defaults come from AIORG_TASK_ID, AIORG_AGENT_ID and AIORG_API_URL.",
].join("\n");

type Command =
  | { readonly kind: "claim"; readonly taskId: string; readonly agentId: string }
  | {
      readonly kind: "report";
      readonly taskId: string;
      readonly agentId: string;
      readonly artifact: { readonly text: string } | { readonly file: string };
    };

type Parsed =
  | { readonly ok: true; readonly command: Command }
  | { readonly ok: false; readonly message: string };

const OPTION_NAMES = ["task", "agent", "artifact", "artifact-file"] as const;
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
  if (positionals.length !== 1) return { ok: false, message: "give exactly one command" };
  if (taskId === undefined || taskId === "") return { ok: false, message: "task id is missing" };
  if (agentId === undefined || agentId === "") return { ok: false, message: "agent id is missing" };
  const [name] = positionals;
  if (name === "claim") return { ok: true, command: { kind: "claim", taskId, agentId } };
  if (name !== "report") return { ok: false, message: `unknown command: ${name ?? ""}` };
  const text = values.artifact;
  const file = values["artifact-file"];
  if (text !== undefined && file === undefined) {
    return { ok: true, command: { kind: "report", taskId, agentId, artifact: { text } } };
  }
  if (text === undefined && file !== undefined) {
    return { ok: true, command: { kind: "report", taskId, agentId, artifact: { file } } };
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
  const task = workBoardTask.safeParse(json);
  if (!task.success) {
    deps.err("aiorg: the server answered in an unexpected shape");
    return EXIT_REFUSED;
  }
  deps.out(describeTask(task.data));
  return EXIT_OK;
};

/** Lets an agent claim a task and report its result through the app's HTTP API. */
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
  const taskPath = `/api/tasks/${encodeURIComponent(command.taskId)}`;
  if (command.kind === "claim") {
    return post(deps, apiUrl, `${taskPath}/claim`, { agentId: command.agentId });
  }
  let artifact: string;
  if ("text" in command.artifact) {
    artifact = command.artifact.text;
  } else {
    try {
      artifact = await deps.readTextFile(command.artifact.file);
    } catch (cause) {
      deps.err(
        `aiorg: cannot read ${command.artifact.file}: ${cause instanceof Error ? cause.message : String(cause)}`,
      );
      return EXIT_USAGE;
    }
  }
  return post(deps, apiUrl, `${taskPath}/report`, { agentId: command.agentId, artifact });
};

export const readUtf8File = (path: string): Promise<string> => readFile(path, "utf8");
