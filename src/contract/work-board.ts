import { z } from "zod";

// HTTP contract between the server and the web app. Dates travel as ISO 8601 strings.

export const submitRequestBody = z.object({ text: z.string() });
export type SubmitRequestBody = z.infer<typeof submitRequestBody>;

export const submitRequestResponse = z.object({ taskId: z.string() });
export type SubmitRequestResponse = z.infer<typeof submitRequestResponse>;

export const claimTaskBody = z.object({});
export type ClaimTaskBody = z.infer<typeof claimTaskBody>;

export const reportTaskBody = z.object({ artifact: z.string() });
export type ReportTaskBody = z.infer<typeof reportTaskBody>;

export const workBoardTask = z.discriminatedUnion("state", [
  z.object({
    id: z.string(),
    request: z.string(),
    state: z.literal("unclaimed"),
    createdAt: z.iso.datetime(),
  }),
  z.object({
    id: z.string(),
    request: z.string(),
    state: z.literal("claimed"),
    claimedBy: z.string(),
    createdAt: z.iso.datetime(),
    claimedAt: z.iso.datetime(),
  }),
  z.object({
    id: z.string(),
    request: z.string(),
    state: z.literal("completed"),
    claimedBy: z.string(),
    createdAt: z.iso.datetime(),
    claimedAt: z.iso.datetime(),
    completedAt: z.iso.datetime(),
    artifact: z.string(),
  }),
  z.object({
    id: z.string(),
    request: z.string(),
    state: z.literal("abandoned"),
    claimedBy: z.string(),
    createdAt: z.iso.datetime(),
    claimedAt: z.iso.datetime(),
    abandonedAt: z.iso.datetime(),
    /** How the agent's run ended without a result or a question for the owner. */
    runEnding: z.enum(["ended-without-result", "failed", "timed-out", "not-started"]),
    /** The end of the agent's output, secrets hidden (for "not-started", why it did not start). */
    outputTail: z.string(),
  }),
]);
export type WorkBoardTask = z.infer<typeof workBoardTask>;

export const workBoardResponse = z.object({ tasks: z.array(workBoardTask) });
export type WorkBoardResponse = z.infer<typeof workBoardResponse>;

export const errorCode = z.enum([
  "invalid-request",
  "forbidden",
  "unauthorized",
  "not-found",
  "unsupported-media-type",
  "already-claimed",
  "not-claimed",
  "claimed-by-another-agent",
  "already-completed",
  "abandoned",
  "already-answered",
  "decision-not-recorded",
  "payload-too-large",
  "internal-error",
  // Publishing a task's code changes (ADR 0007).
  "publication-not-configured",
  "run-not-found",
  "no-changes",
  "nothing-to-push",
  "not-pushed",
  "pull-request-not-found",
  "content-refused",
  "content-check-unavailable",
  "git-failed",
  "github-failed",
  // A push held for the owner's approval (workflow changes that may reach secrets, ADR 0007).
  "workflow-needs-approval",
  "changed-since-approval",
  "push-rejected",
  "push-awaits-approval",
  "push-decision-required",
  "no-held-push",
]);
export type ErrorCode = z.infer<typeof errorCode>;

export const errorResponse = z.object({
  error: z.object({ code: errorCode, message: z.string() }),
});
export type ErrorResponse = z.infer<typeof errorResponse>;
