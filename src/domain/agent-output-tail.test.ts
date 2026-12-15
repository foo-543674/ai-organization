import { describe, expect, it } from "vitest";
import { AGENT_OUTPUT_TAIL_MAX_LENGTH, tailOfAgentOutput } from "./agent-output-tail.js";

describe("tailOfAgentOutput", () => {
  it("keeps an empty output empty", () => {
    expect(tailOfAgentOutput("")).toBe("");
  });

  it("keeps an output of exactly the limit whole", () => {
    const output = "a".repeat(AGENT_OUTPUT_TAIL_MAX_LENGTH);
    expect(tailOfAgentOutput(output)).toBe(output);
  });

  it("keeps only the last characters of a longer output", () => {
    const output = "x" + "b".repeat(AGENT_OUTPUT_TAIL_MAX_LENGTH);
    expect(tailOfAgentOutput(output)).toBe("b".repeat(AGENT_OUTPUT_TAIL_MAX_LENGTH));
  });

  it("drops trailing whitespace before counting", () => {
    expect(tailOfAgentOutput("権限がありません\n\n")).toBe("権限がありません");
  });

  it("never splits a character outside the basic plane", () => {
    const output = "😀".repeat(AGENT_OUTPUT_TAIL_MAX_LENGTH + 1);
    expect(tailOfAgentOutput(output)).toBe("😀".repeat(AGENT_OUTPUT_TAIL_MAX_LENGTH));
  });
});
