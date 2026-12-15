import { createServer, connect } from "node:net";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { it, expect } from "vitest";
import { readPeerCredentials } from "./read-peer-credentials.js";
it("reads credentials from the accepted Unix socket", async () => {
  const path = join(tmpdir(), randomUUID());
  const server = createServer();
  server.listen(path);
  await once(server, "listening");
  const credentials = new Promise((resolve) =>
    server.once("connection", (socket) => {
      resolve(readPeerCredentials(socket));
    }),
  );
  const client = connect(path);
  try {
    expect(await credentials).toEqual({
      pid: process.pid,
      uid: process.getuid?.(),
      gid: process.getgid?.(),
    });
  } finally {
    client.destroy();
    server.close();
  }
});
