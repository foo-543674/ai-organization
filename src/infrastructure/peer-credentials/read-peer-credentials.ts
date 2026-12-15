import { spawn } from "node:child_process";
import type { Socket } from "node:net";

export interface PeerCredentials {
  readonly pid: number;
  readonly uid: number;
  readonly gid: number;
}

const script = String.raw`use Socket;
my $c = getsockopt(STDIN, SOL_SOCKET, SO_PEERCRED) or exit 2;
my ($pid,$uid,$gid) = unpack("i3", $c);
print "$pid $uid $gid\n";`;

export const readPeerCredentials = (socket: Socket): Promise<PeerCredentials | undefined> =>
  new Promise<PeerCredentials | undefined>((resolve) => {
    const child = spawn("perl", ["-e", script], { stdio: [socket, "pipe", "pipe"], timeout: 3000 });
    let output = "";
    child.stdout.on("data", (chunk: Buffer) => {
      output += chunk.toString();
    });
    child.stderr.resume();
    child.on("error", () => {
      resolve(undefined);
    });
    child.on("close", (code) => {
      const match = /^([1-9]\d{0,9}) (\d{1,10}) (\d{1,10})\n$/.exec(output);
      resolve(
        code === 0 && match
          ? { pid: Number(match[1]), uid: Number(match[2]), gid: Number(match[3]) }
          : undefined,
      );
    });
  }).catch(() => undefined);
