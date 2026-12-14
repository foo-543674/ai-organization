import { readUtf8File, runCli } from "./run-cli.js";

// Entry of the `aiorg` command that agents call (bin/aiorg runs the built copy of this file).
process.exitCode = await runCli({
  argv: process.argv.slice(2),
  env: process.env,
  fetch: globalThis.fetch,
  readTextFile: readUtf8File,
  out: (line) => {
    process.stdout.write(`${line}\n`);
  },
  err: (line) => {
    process.stderr.write(`${line}\n`);
  },
});
