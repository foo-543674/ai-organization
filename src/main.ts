import { fileContextStore } from "./infrastructure/context/file-context-store.js";
import { sqliteContextAdditionRepository } from "./infrastructure/sqlite/sqlite-context-addition-repository.js";
import { createServer } from "node:http";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { dispatchEvents } from "./application/dispatch-events.js";
import { parseOrganizationId } from "./domain/ids.js";
import { commandAgentLauncher } from "./infrastructure/agents/command-agent-launcher.js";
import { systemClock } from "./infrastructure/clock/system-clock.js";
import { readConfig } from "./infrastructure/config/read-config.js";
import {
  randomAgentIdIssuer,
  randomContextAdditionIdIssuer,
  randomEscalationIdIssuer,
  randomEventIdIssuer,
  randomTaskIdIssuer,
} from "./infrastructure/ids/random-id-issuers.js";
import { openDatabase } from "./infrastructure/sqlite/open-database.js";
import { sqliteEscalationRepository } from "./infrastructure/sqlite/sqlite-escalation-repository.js";
import { sqliteEventLog } from "./infrastructure/sqlite/sqlite-event-log.js";
import { sqliteTaskRepository } from "./infrastructure/sqlite/sqlite-task-repository.js";
import { createRequestListener } from "./interfaces/http/create-request-listener.js";

// Composition root: reads the environment and the config file, and wires infrastructure into
// the use cases. NOTE: provisional — one organization per process (one box per Organization,
// ADR 0002).
const host = process.env["HOST"] ?? "127.0.0.1";
const port = Number(process.env["PORT"] ?? "8787");
const dbPath = process.env["AIORG_DB_PATH"] ?? "data/aiorg.sqlite";
const organization = parseOrganizationId(process.env["AIORG_ORGANIZATION_ID"] ?? "default");
if (!organization.ok) {
  console.error("AIORG_ORGANIZATION_ID is not a valid id");
  process.exit(1);
}
const config = readConfig(process.env["AIORG_CONFIG"], {
  cwd: process.cwd(),
  // dist/server/main.js -> <app root>/bin
  cliBinDir: fileURLToPath(new URL("../../bin", import.meta.url)),
});
if (!config.ok) {
  console.error(`AIORG_CONFIG is invalid: ${config.error.reason}`);
  process.exit(1);
}
const agentApiUrl = process.env["AIORG_AGENT_API_URL"] ?? `http://127.0.0.1:${String(port)}`;

const db = openDatabase(dbPath);
const escalations = sqliteEscalationRepository(db);
const tasks = sqliteTaskRepository(db);
const reportError = (error: unknown): void => {
  console.error(error);
};

const agents = commandAgentLauncher({
  agents: config.value.agents,
  contextDirs: config.value.contextDirs,
  cliBinDir: config.value.cliBinDir,
  apiUrl: agentApiUrl,
  hostEnv: process.env,
});
const dispatch = dispatchEvents({
  events: sqliteEventLog(db),
  tasks,
  escalations,
  agents,
  agentIds: randomAgentIdIssuer,
  clock: systemClock,
  reportRun: (assignment, outcome) => {
    const who = `${assignment.role} ${assignment.agentId} on task ${assignment.event.taskId}`;
    if (outcome.kind === "finished") console.log(`agent finished: ${who}`);
    else if (outcome.kind === "not-configured") console.log(`agent not-configured: ${who}`);
    else console.error(`agent run ended with ${outcome.kind}: ${who}`, outcome);
  },
  reportSkip: (skipped) => {
    const why = skipped.kind === "task-taken" ? `task is ${skipped.state}` : skipped.kind;
    console.log(`event ${skipped.event.id} skipped: ${why}`);
  },
  reportError,
});

const server = createServer(
  createRequestListener({
    tasks,
    escalations,
    contextStore: fileContextStore(config.value.contextDirs),
    additions: sqliteContextAdditionRepository(db),
    additionIds: randomContextAdditionIdIssuer,
    escalationIds: randomEscalationIdIssuer,
    ids: randomTaskIdIssuer,
    eventIds: randomEventIdIssuer,
    clock: systemClock,
    organizationId: organization.value,
    allowedHosts: [
      `127.0.0.1:${String(port)}`,
      `localhost:${String(port)}`,
      ...(process.env["AIORG_ALLOWED_HOSTS"]?.split(",").filter((host) => host !== "") ?? []),
    ],
    webRoot: resolve("dist/web"),
    reportError,
  }),
);

// The dispatcher polls the event table. Ticks never overlap; agent runs continue in the
// background and are stopped on shutdown.
let ticking = false;
const dispatchTimer = setInterval(() => {
  if (ticking) return;
  ticking = true;
  dispatch()
    .catch(reportError)
    .finally(() => {
      ticking = false;
    });
}, config.value.dispatchIntervalMs);

server.listen(port, host, () => {
  console.log(`ai-organization listening on http://${host}:${String(port)}`);
});

let shuttingDown = false;
const shutdown = (): void => {
  if (shuttingDown) return;
  shuttingDown = true;
  clearInterval(dispatchTimer);
  void agents.terminateAll().finally(() => {
    server.close(() => {
      db.close();
      process.exit(0);
    });
  });
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
