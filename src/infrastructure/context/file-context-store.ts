import { constants } from "node:fs";
import { chmod, mkdir, open, lstat } from "node:fs/promises";
import { join, dirname, resolve } from "node:path";
import type { ContextEntry, ContextStore } from "../../application/context-store.js";

const oneLine = (value: string): string => value.replace(/\r\n|[\r\n]/g, " ");

const markdown = (entry: ContextEntry): string => {
  const heading = entry.owner === "owner" ? entry.addedAt.toISOString() : entry.heading;
  const lines = [`## ${heading}`, ""];
  if (entry.owner === "organization") {
    lines.push(
      `- 依頼: ${oneLine(entry.request)}`,
      `- 判断が要ったこと: ${oneLine(entry.question)}`,
      `- 判断: ${oneLine(entry.judgment)}`,
      `- 理由: ${oneLine(entry.reason)}`,
      "",
    );
  }
  return [...lines, entry.text, "", ""].join("\n");
};

export const prepareContextDirectory = async (dir: string): Promise<void> => {
  const absolute = resolve(dir);
  const first = await mkdir(absolute, { recursive: true, mode: 0o755 });
  let current = absolute;
  for (;;) {
    const info = await lstat(current);
    if (!info.isDirectory() || info.uid !== process.geteuid?.())
      throw new Error("Unsafe context directory");
    await chmod(current, 0o755);
    if (first === undefined || current === first || current === dirname(current)) break;
    current = dirname(current);
  }
};

// NOTE: Local directories stand in for the two working copies. No git operations or pushes.
export const fileContextStore = (dirs: {
  readonly organization: string;
  readonly owner: string;
}): ContextStore => ({
  append: async (entry) => {
    const dir = dirs[entry.owner];
    const location = join(dir, `${entry.layer}.md`);
    await prepareContextDirectory(dir);
    const appended = markdown(entry);
    const file = await open(
      location,
      constants.O_APPEND |
        constants.O_WRONLY |
        constants.O_CREAT |
        constants.O_NOFOLLOW |
        constants.O_NONBLOCK,
      0o644,
    );
    try {
      const info = await file.stat();
      if (!info.isFile() || info.uid !== process.geteuid?.() || info.nlink !== 1)
        throw new Error("Unsafe context file");
      await file.chmod(0o644);
      await file.appendFile(appended, "utf8");
    } finally {
      await file.close();
    }
    return { location, appended };
  },
});
