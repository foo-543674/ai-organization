declare const brand: unique symbol;

/**
 * The end of what an agent printed before its run ended, kept so the owner can see why a task
 * stopped without a result. The launcher has already replaced secrets in the text it hands over.
 */
export type AgentOutputTail = string & { readonly [brand]: "AgentOutputTail" };

/** How many characters of an agent's output the owner is shown: enough for a final message. */
export const AGENT_OUTPUT_TAIL_MAX_LENGTH = 2000;

/** Keeps the last characters of an agent's output (never splitting a character in two). */
export const tailOfAgentOutput = (output: string): AgentOutputTail => {
  const characters = Array.from(output.trimEnd());
  return characters
    .slice(Math.max(0, characters.length - AGENT_OUTPUT_TAIL_MAX_LENGTH))
    .join("") as AgentOutputTail;
};
