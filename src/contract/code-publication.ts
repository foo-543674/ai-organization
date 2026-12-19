import { z } from "zod";

// What the `aiorg` command and the server exchange to publish a task's code changes (ADR 0007).

export const commitBody = z.object({
  message: z.string(),
  replaceUnpushed: z.boolean().default(false),
});
export const commitResponse = z.object({ commit: z.string(), parent: z.string() });
export type CommitResponse = z.infer<typeof commitResponse>;

/**
 * A push either went out, or waits for the owner's approval because its workflow changes may
 * reach the Organization's secrets (ADR 0007); then the server pushes it if the owner approves.
 */
export const pushResponse = z.discriminatedUnion("state", [
  z.object({ state: z.literal("pushed"), branch: z.string(), commit: z.string() }),
  z.object({
    state: z.literal("awaiting-approval"),
    escalationId: z.string(),
    commit: z.string(),
    /** Where: "<path>:<line> <term>", or "<path> not-a-file". */
    findings: z.array(z.string()),
    /** The owner approved earlier commits of the task, but the commits changed after that. */
    spentApproval: z.object({ escalationId: z.string(), commit: z.string() }).optional(),
  }),
]);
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

export const pullRequestUpdateBody = z.object({ title: z.string(), body: z.string() });
export const pullRequestUpdateResponse = z.object({ number: z.int(), url: z.string() });
export type PullRequestUpdateResponse = z.infer<typeof pullRequestUpdateResponse>;

export const pullRequestShowResponse = z.object({
  number: z.int(),
  url: z.string(),
  title: z.string(),
  body: z.string(),
  titleCut: z.int().optional(),
  bodyCut: z.int().optional(),
});

/** A reply to feedback the server quoted to the executor (ADR 0008 decision 11). */
export const replyBody = z.object({
  /** The thread's id, or the comment's or review's id, as the server quoted it. */
  to: z.string().min(1).max(200),
  body: z.string(),
  /** Resolve the review thread with the reply. */
  resolve: z.boolean().default(false),
});
export const replyResponse = z.object({ url: z.string(), resolved: z.boolean() });
export type ReplyResponse = z.infer<typeof replyResponse>;

export const checksResponse = z.object({
  commit: z.string(),
  state: z.enum(["pending", "success", "failure"]),
  checks: z.array(
    z.object({
      name: z.string(),
      status: z.string(),
      conclusion: z.string().nullable(),
      logTail: z.string().optional(),
      output: z
        .object({
          title: z.string().optional(),
          summary: z.string().optional(),
          text: z.string().optional(),
          annotations: z.array(
            z.object({
              path: z.string(),
              line: z.int().optional(),
              level: z.string(),
              message: z.string(),
            }),
          ),
          annotationsUnavailable: z.string().optional(),
        })
        .optional(),
    }),
  ),
});
export type ChecksResponse = z.infer<typeof checksResponse>;
