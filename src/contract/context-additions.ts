import { z } from "zod";

export const CONTEXT_TEXT_MAX_LENGTH = 20_000;

const layer = z.enum([
  "one-off",
  "universal-way-of-thinking",
  "situational-way-of-thinking",
  "purpose-context",
]);

export const addContextBody = z.object({
  agentId: z.string(),
  layer,
  text: z.string().trim().min(1).max(CONTEXT_TEXT_MAX_LENGTH),
});

const facts = {
  id: z.string(),
  escalationId: z.string(),
  taskId: z.string(),
  text: addContextBody.shape.text,
  addedBy: z.string(),
  addedAt: z.iso.datetime(),
};

export const contextAddition = z.discriminatedUnion("placement", [
  z.strictObject({
    ...facts,
    layer: z.literal("one-off"),
    placement: z.literal("kept-with-task"),
    owner: z.literal("task"),
  }),
  z.strictObject({
    ...facts,
    layer: z.literal("purpose-context"),
    placement: z.literal("applied"),
    owner: z.literal("organization"),
    location: z.string(),
  }),
  z.strictObject({
    ...facts,
    layer: z.enum(["universal-way-of-thinking", "situational-way-of-thinking"]),
    placement: z.literal("awaiting-owner-review"),
    owner: z.literal("owner"),
    appended: z.string().min(1),
    location: z.string(),
  }),
]);
export type ContextAddition = z.infer<typeof contextAddition>;

export const contextAdditionsResponse = z.object({ contextAdditions: z.array(contextAddition) });
export type ContextAdditionsResponse = z.infer<typeof contextAdditionsResponse>;
