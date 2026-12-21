import { lstatSync } from "node:fs";
import { chmod, mkdir, unlink } from "node:fs/promises";
import { readPrivateFile } from "./infrastructure/config/read-private-file.js";
import type { CodePublication } from "./application/code-publication.js";
import { err, ok } from "./domain/result.js";
import { readForbiddenContent } from "./infrastructure/code/published-content.js";
import { gitAuthorization, gitHubRepositoryApi } from "./infrastructure/github/github-api.js";
import { gitHubCodePublication } from "./infrastructure/github/github-code-publication.js";
import { once } from "node:events";
import { dirname, resolve } from "node:path";
import { agentUserPool, ownedByAgentUser } from "./infrastructure/agents/agent-user-pool.js";
import { prepareStorage } from "./prepare-storage.js";
import { readPeerCredentials } from "./infrastructure/peer-credentials/read-peer-credentials.js";
import { fileContextStore } from "./infrastructure/context/file-context-store.js";
import { sqliteContextAdditionRepository } from "./infrastructure/sqlite/sqlite-context-addition-repository.js";
import { createServer } from "node:http";

import { dispatchEvents } from "./application/dispatch-events.js";
import { parseOrganizationId } from "./domain/ids.js";
import { commandAgentLauncher } from "./infrastructure/agents/command-agent-launcher.js";
import { isHttpsUrl, taskWorktrees } from "./infrastructure/code/task-worktrees.js";
import { systemClock } from "./infrastructure/clock/system-clock.js";
import {
  randomAgentIdIssuer,
  randomContextAdditionIdIssuer,
  randomEscalationIdIssuer,
  randomEventIdIssuer,
  randomPullRequestHandoffIdIssuer,
  randomTaskIdIssuer,
} from "./infrastructure/ids/random-id-issuers.js";
import { ownerWordingOf } from "./application/owner-wording.js";
import { endHandoffsOfStoppedRuns, watchPullRequests } from "./application/watch-pull-requests.js";
import { adoptOpenPullRequests } from "./application/adopt-open-pull-requests.js";
import {
  gitHubPullRequestMerging,
  gitHubPullRequestReading,
  gitHubThreadResolution,
} from "./infrastructure/github/github-pull-request-reading.js";
import { sqlitePullRequestHandoffRepository } from "./infrastructure/sqlite/sqlite-pull-request-handoff-repository.js";
import { sqliteEscalationRepository } from "./infrastructure/sqlite/sqlite-escalation-repository.js";
import { sqlitePushHoldRepository } from "./infrastructure/sqlite/sqlite-push-hold-repository.js";
import { sqliteEventLog } from "./infrastructure/sqlite/sqlite-event-log.js";
import { sqliteTaskRepository } from "./infrastructure/sqlite/sqlite-task-repository.js";
import {
  createOwnerListener,
  createAgentListener,
} from "./interfaces/http/create-request-listener.js";

// Composition root: reads the environment and the config file, and wires infrastructure into
// the use cases. NOTE: provisional — one organization per process (one box per Organization,
// ADR 0002).
const host = process.env["HOST"] ?? "127.0.0.1";
const port = Number(process.env["PORT"] ?? "8787");
const organization = parseOrganizationId(process.env["AIORG_ORGANIZATION_ID"] ?? "default");
if (!organization.ok) {
  console.error("AIORG_ORGANIZATION_ID is not a valid id");
  process.exit(1);
}
const { config, db, key, dataDir } = await prepareStorage("serve");
const apiSocket = resolve(process.env["AIORG_AGENT_SOCKET"] ?? "run/agent.sock");
const runDir = dirname(apiSocket);
if (runDir === dataDir || config.value.agentUsers.homes === dataDir)
  throw new Error("Database directory must be private");
const created = await mkdir(runDir, { recursive: true, mode: 0o755 });
const info = lstatSync(runDir);
if (!info.isDirectory() || info.uid !== process.geteuid?.() || (info.mode & 0o022) !== 0)
  throw new Error("Unsafe socket directory");
if (created !== undefined || runDir === resolve("run")) await chmod(runDir, 0o755);
const stale = lstatSync(apiSocket, { throwIfNoEntry: false });
if (stale) {
  if (!stale.isSocket()) throw new Error("Agent socket path is occupied");
  await unlink(apiSocket);
}

const escalations = sqliteEscalationRepository(db);
const pushHolds = sqlitePushHoldRepository(db);
const tasks = sqliteTaskRepository(db);
const handoffs = sqlitePullRequestHandoffRepository(db);
const reportError = (error: unknown): void => {
  console.error(error);
};

const pool = agentUserPool(config.value.agentUsers, {
  quarantine: (uid, error) => {
    console.error("Quarantined agent uid", uid, error);
  },
});
const code = config.value.codeRepository;
const publishing = code?.publish;
const agentOwned = ownedByAgentUser(config.value.agentUsers);
// The Organization's GitHub App (ADR 0007). Its tokens stay in the server: one is issued for each
// clone-and-fetch (read only) and each publishing operation.
const github =
  publishing === undefined
    ? undefined
    : gitHubRepositoryApi({
        apiUrl: publishing.github.apiUrl,
        appId: publishing.github.appId,
        ...(publishing.github.installationId === undefined
          ? {}
          : { installationId: publishing.github.installationId }),
        // Refused when other users (the agents) could read it.
        privateKey: async () => {
          const key = await readPrivateFile(publishing.github.privateKeyFile, agentOwned);
          if (!key.ok) throw new Error(`the App's private key cannot be read (${key.error})`);
          return key.value;
        },
        owner: publishing.github.owner,
        repository: publishing.github.repository,
      });
const worktrees =
  code === undefined
    ? undefined
    : taskWorktrees(code, {
        leftBehind: pool.leftBehind,
        // Lets the server clone a repository only the Organization can see (ADR 0006 decision 1).
        // The worktrees use it for https URLs only.
        ...(github === undefined
          ? {}
          : {
              readAuthorization: async () => {
                const token = await github.issueReadToken();
                return token.ok ? ok(gitAuthorization(token.value)) : token;
              },
            }),
      });
if (worktrees !== undefined) {
  // Only a claimed task, or one awaiting its pull request (ADR 0008), can still be resumed, and a
  // held push still needs the commits of its task's worktree, also after the task ended (ADR 0007
  // decision 8); the other worktrees are no longer needed (ADR 0006). Nothing has been dispatched
  // yet, so no agent is using any of them.
  const claimed = (await tasks.list(organization.value))
    .filter((task) => task.state === "claimed" || task.state === "awaiting-pull-request")
    .map((task) => task.id);
  const holding = await pushHolds.tasksWithPendingPush(organization.value);
  await worktrees.removeExcept(new Set([...claimed, ...holding])).catch(reportError);
}
await endHandoffsOfStoppedRuns({
  organizationId: organization.value,
  tasks,
  handoffs,
  clock: systemClock,
});

if (publishing?.businessTerms.kind === "off")
  console.log(
    "business-term check is off (codeRepository.publish.businessTermsCheck); secrets are still checked before a push or a pull request",
  );
const { ownerLanguage } = config.value;
// The server's own questions to the owner have fixed wording (ADR 0008 decision 8).
const { wording: ownerWording, recognized } = ownerWordingOf(ownerLanguage);
if (!recognized)
  console.log(
    `ownerLanguage "${ownerLanguage ?? ""}" has no built-in wording; the server's own questions are written in English`,
  );
const agents = commandAgentLauncher({
  ...(worktrees === undefined ? {} : { worktrees }),
  publishes: publishing !== undefined,
  ...(ownerLanguage === undefined ? {} : { ownerLanguage }),
  reportError,
  agents: config.value.agents,
  contextDirs: config.value.contextDirs,
  cliBinDir: config.value.cliBinDir,
  apiSocket,
  pool,
  hostEnv: process.env,
});
const dispatch = dispatchEvents({
  events: sqliteEventLog(db),
  tasks,
  escalations,
  handoffs,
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
  reportAbandoned: (task) => {
    console.log(`task ${task.id} abandoned: ${task.claimedBy} ${task.runEnding}`);
  },
  reportError,
});
// Runs still settling their task, so shutdown closes the database only after they wrote it.
const settling = new Set<Promise<void>>();

const notConfigured = () => Promise.resolve(err({ kind: "publication-not-configured" as const }));
const publication: CodePublication =
  publishing === undefined || github === undefined || worktrees === undefined || code === undefined
    ? {
        commit: notConfigured,
        push: notConfigured,
        updateBranch: notConfigured,
        openPullRequest: notConfigured,
        updatePullRequest: notConfigured,
        readPullRequest: notConfigured,
        readChecks: notConfigured,
        replyInThread: notConfigured,
        commentOnPullRequest: notConfigured,
        resolveThread: notConfigured,
      }
    : gitHubCodePublication({
        worktrees,
        github,
        readerOf: (work) => agents.readerOf(work.agentId, work.taskId),
        author: publishing.author,
        baseBranch: code.branch,
        pushesOverHttps: isHttpsUrl(code.url),
        // The values of the variables passed to any agent: none of them may leave the box in a
        // push or a pull request (ADR 0007). PATH and HOME are not secrets.
        forbiddenContent: readForbiddenContent(
          publishing.businessTerms,
          Object.values(config.value.agents)
            .flatMap((agent) => agent.passEnv)
            .filter((name) => name !== "PATH" && name !== "HOME")
            .map((name) => process.env[name])
            .filter((value): value is string => value !== undefined),
          agentOwned,
        ),
        checksWaitMs: publishing.checksWaitMs,
        checksPollMs: publishing.checksPollMs,
      });

// Whose pull request comments go to the executor (ADR 0008 decision 7); nobody's without publishing.
const commentAuthors = publishing?.commentAuthors ?? [];
const deps = {
  tasks,
  escalations,
  handoffs,
  pushHolds,
  ownerWording,
  commentAuthors,
  contextStore: fileContextStore(config.value.contextDirs),
  additions: sqliteContextAdditionRepository(db),
  additionIds: randomContextAdditionIdIssuer,
  escalationIds: randomEscalationIdIssuer,
  ids: randomTaskIdIssuer,
  eventIds: randomEventIdIssuer,
  clock: systemClock,
  publication,
  organizationId: organization.value,
  allowedHosts: [
    `127.0.0.1:${String(port)}`,
    `localhost:${String(port)}`,
    ...(process.env["AIORG_ALLOWED_HOSTS"]?.split(",").filter((host) => host !== "") ?? []),
  ],
  webRoot: resolve(import.meta.dirname, "../web"),
  reportError,
};
const server = createServer(createOwnerListener(deps, key));
const agentServer = createAgentListener(
  deps,
  readPeerCredentials,
  (uid) => agents.identify(uid),
  () => agents.snapshot(),
);
agentServer.listen(apiSocket);
await once(agentServer, "listening");
await chmod(apiSocket, 0o666);
server.listen(port, host);
await once(server, "listening");
console.log(`ai-organization listening on http://${host}:${String(port)}`);

// The dispatcher polls the event table. Ticks never overlap; agent runs continue in the
// background and are stopped on shutdown.
let ticking = false;
const dispatchTimer = setInterval(() => {
  if (ticking) return;
  ticking = true;
  dispatch()
    .then((runs) => {
      for (const run of runs) {
        settling.add(run);
        void run.finally(() => settling.delete(run));
      }
    })
    .catch(reportError)
    .finally(() => {
      ticking = false;
    });
}, config.value.dispatchIntervalMs);

// The state trigger (ADR 0008): the server reads the pull requests of the tasks awaiting them and
// writes events when they are blocked. Ticks never overlap; shutdown waits for the one running.
const watch =
  github === undefined || publishing === undefined
    ? undefined
    : {
        step: watchPullRequests({
          organizationId: organization.value,
          tasks,
          escalations,
          handoffs,
          pullRequests: gitHubPullRequestReading(github, commentAuthors),
          threads: gitHubThreadResolution(github),
          merging: gitHubPullRequestMerging(github),
          commentAuthors,
          handoffIds: randomPullRequestHandoffIdIssuer,
          eventIds: randomEventIdIssuer,
          escalationIds: randomEscalationIdIssuer,
          clock: systemClock,
          ownerWording,
          // The threads resolved unread are named to the owner here, after the task ended: link and
          // authors only, in the server's log (ADR 0008 decision 7; no agent reads it).
          reportSettled: (task, dismissed) => {
            console.log(
              `task ${task.id} completed: pull request ${task.pullRequest?.outcome ?? ""}`,
            );
            for (const { thread } of dismissed)
              console.log(
                `task ${task.id} pull request thread resolved unread by the server: ${thread.url} by ${thread.authors.join(", ")}`,
              );
          },
          reportDismissed: (task, thread) => {
            console.log(
              `task ${task.id} pull request thread of authors who may not write resolved unread: ${thread.id}`,
            );
          },
          reportMerging: (task, done) => {
            console.log(
              `task ${task.id} pull request #${String(task.pullRequest.number)}: ${done}`,
            );
          },
          reportHandedOff: (handoff) => {
            console.log(`task ${handoff.taskId} pull request blocked: handed back to its executor`);
          },
          reportEscalated: (handoff) => {
            console.log(`task ${handoff.taskId} pull request blocked: the owner is asked`);
          },
          reportUnread: (task, reason) => {
            console.error(`task ${task.id} pull request not read: ${reason}`);
          },
          reportAutoMergeUnread: (reason) => {
            console.error(
              `whether the repository allows auto-merge not read (no reservation, merge or merge question this round): ${reason}`,
            );
          },
        }),
        intervalMs: publishing.pullRequestWatchMs,
      };
// Before the first step of the watch, the tasks that completed before their pull request was
// recorded are put back on the pull request still open from their branch (ADR 0008 "移行"). It
// asks GitHub, so it runs after start-up in the background, in the watch's slot; a task GitHub
// could not be asked about is asked again at the next start.
let watching: Promise<void> | undefined =
  github === undefined || publishing === undefined
    ? undefined
    : adoptOpenPullRequests({
        organizationId: organization.value,
        tasks,
        pullRequests: gitHubPullRequestReading(github),
        clock: systemClock,
        reportAdopted: (task) => {
          console.log(
            `task ${task.id} awaits its open pull request #${String(task.pullRequest.number)} again (${task.claimedBy})`,
          );
        },
        reportUnread: (task, reason) => {
          console.error(`task ${task.id} not looked up for an open pull request: ${reason}`);
        },
      })()
        .catch(reportError)
        .finally(() => {
          watching = undefined;
        });
const watchTimer =
  watch === undefined
    ? undefined
    : setInterval(() => {
        if (watching !== undefined) return;
        watching = watch
          .step()
          .catch(reportError)
          .finally(() => {
            watching = undefined;
          });
      }, watch.intervalMs);

let shuttingDown = false;
const shutdown = (): void => {
  if (shuttingDown) return;
  shuttingDown = true;
  clearInterval(dispatchTimer);
  if (watchTimer !== undefined) clearInterval(watchTimer);
  // Closing a Node Unix server also unlinks its socket.
  void Promise.all([
    agents.terminateAll().then(() => Promise.allSettled([...settling])),
    watching ?? Promise.resolve(),
    server[Symbol.asyncDispose](),
    agentServer[Symbol.asyncDispose](),
  ])
    .then(() => {
      db.close();
    })
    .catch((error: unknown) => {
      reportError(error);
      process.exitCode = 1;
    });
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
