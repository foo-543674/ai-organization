import { appendFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { ContextEntry, ContextStore } from "../../application/context-store.js";

const oneLine = (value: string): string => value.replace(/\r\n|[\r\n]/g, " ");

const markdown = (entry: ContextEntry): string => {
  const lines = [`## ${entry.heading}`, ""];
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

// NOTE: Local directories stand in for the two working copies. No git operations or pushes.
export const fileContextStore = (dirs: {
  readonly organization: string;
  readonly owner: string;
}): ContextStore => ({
  append: async (entry) => {
    const dir = dirs[entry.owner];
    const location = join(dir, `${entry.layer}.md`);
    await mkdir(dir, { recursive: true });
    await appendFile(location, markdown(entry), "utf8");
    return location;
  },
});
