import { z } from "zod";

// What the `aiorg` command and the server exchange to publish a task's code changes (ADR 0007).

export const commitBody = z.object({
  message: z.string(),
  replaceUnpushed: z.boolean().default(false),
});
export const commitResponse = z.object({ commit: z.string(), parent: z.string() });
export type CommitResponse = z.infer<typeof commitResponse>;

export const pushResponse = z.object({ branch: z.string(), commit: z.string() });
export type PushResponse = z.infer<typeof pushResponse>;

export const pullRequestBody = z.object({
  title: z.string(),
  body: z.string(),
  draft: z.boolean().default(false),
  autoMerge: z.boolean().default(false),
});
export const pullRequestResponse = z.object({
  number: z.int(),
  url: z.string(),
  created: z.boolean(),
  autoMerge: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("not-requested") }),
    z.object({ kind: z.literal("enabled") }),
    z.object({ kind: z.literal("failed"), reason: z.string() }),
  ]),
});
export type PullRequestResponse = z.infer<typeof pullRequestResponse>;

export const checksResponse = z.object({
  commit: z.string(),
  state: z.enum(["pending", "success", "failure"]),
  checks: z.array(
    z.object({
      name: z.string(),
      status: z.string(),
      conclusion: z.string().nullable(),
      logTail: z.string().optional(),
    }),
  ),
});
export type ChecksResponse = z.infer<typeof checksResponse>;
