import { request } from "node:http";
import { readFileInHome, runCli } from "./run-cli.js";

// Entry of the `aiorg` command that agents call (bin/aiorg runs the built copy of this file).
process.exitCode = await runCli({
  argv: process.argv.slice(2),
  env: process.env,
  post: (path, body) =>
    new Promise((resolve, reject) => {
      const req = request(
        {
          socketPath: process.env["AIORG_API_SOCKET"],
          path,
          method: "POST",
          headers: { "content-type": "application/json" },
        },
        (res) => {
          let text = "";
          res.setEncoding("utf8");
          res.on("data", (chunk: string) => {
            text += chunk;
          });
          res.on("error", reject);
          res.on("end", () => {
            let json: unknown;
            try {
              json = JSON.parse(text);
            } catch {
              json = undefined;
            }
            resolve({ status: res.statusCode ?? 0, json });
          });
        },
      );
      req.on("error", reject);
      req.end(JSON.stringify(body));
    }),
  readTextFile: readFileInHome(process.env["HOME"]),
  out: (line) => {
    process.stdout.write(`${line}\n`);
  },
  err: (line) => {
    process.stderr.write(`${line}\n`);
  },
});
