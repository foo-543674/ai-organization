import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  checkAgentIsolation,
  privateFilesOf,
} from "./infrastructure/agents/check-agent-isolation.js";
import { ownerKey, privateDirectory } from "./infrastructure/config/owner-key.js";
import { parseIsolationCheck, readConfig } from "./infrastructure/config/read-config.js";
import { prepareContextDirectory } from "./infrastructure/context/file-context-store.js";
import { openDatabase } from "./infrastructure/sqlite/open-database.js";

// Both entry points must probe the actual files, including on the first startup.
export const prepareStorage = async (mode: "serve" | "check") => {
  const isolation = parseIsolationCheck(process.env["AIORG_ISOLATION_CHECK"]);
  if (!isolation.ok) {
    console.error(isolation.error.reason);
    process.exit(1);
  }
  const config = readConfig(process.env["AIORG_CONFIG"], {
    cwd: process.cwd(),
    cliBinDir: fileURLToPath(new URL("../../bin", import.meta.url)),
  });
  if (!config.ok) {
    console.error(`AIORG_CONFIG is invalid: ${config.error.reason}`);
    process.exit(1);
  }
  const dbPath = resolve(process.env["AIORG_DB_PATH"] ?? "data/aiorg.sqlite");
  const dataDir = dirname(dbPath);
  const keyFile = resolve(process.env["AIORG_OWNER_KEY_FILE"] ?? join(dataDir, "owner.key"));
  privateDirectory(dataDir);
  const key = ownerKey(keyFile);
  const contexts = Object.values(config.value.contextDirs);
  for (const dir of contexts) {
    if (dir === dataDir || dir.startsWith(dataDir + "/"))
      throw new Error("Context must be outside the database directory");
    await prepareContextDirectory(dir);
  }
  const code = config.value.codeRepository;
  if (code !== undefined) {
    const homes = config.value.agentUsers.homes;
    const within = (path: string, dir: string) => path === dir || path.startsWith(dir + "/");
    for (const dir of [code.cloneDir, code.worktreesDir]) {
      if (within(dir, dataDir) || within(dataDir, dir))
        throw new Error("Code repository must be outside the database directory");
      if (within(dir, homes) || within(homes, dir))
        throw new Error("Code repository must be outside the agent homes");
      if (contexts.some((context) => within(dir, context) || within(context, dir)))
        throw new Error("Code repository must be outside the contexts");
    }
    if (within(code.cloneDir, code.worktreesDir) || within(code.worktreesDir, code.cloneDir))
      throw new Error("Clone and worktrees must be separate directories");
  }
  const db = openDatabase(dbPath);
  const hasAgents = Object.keys(config.value.agents).length > 0;
  if (mode === "check" || isolation.value === "always" || hasAgents) {
    // The App's key and the business-term list are the server's alone (ADR 0007 decision 1).
    const privateFiles = privateFilesOf(config.value.codeRepository?.publish);
    const paths = { dbPath, keyFile, contexts, privateFiles };
    const result = await checkAgentIsolation(config.value.agentUsers, paths);
    if (!result.ok) {
      db.close();
      console.error("Agent isolation check failed", result.error);
      process.exit(1);
    }
    if (mode === "check") console.log(result.value);
    else if (isolation.value === "always") console.log("agent isolation check: ok");
  }
  return { config, db, key, dataDir };
};
