import type { ContextText } from "../domain/context-text.js";

interface Entry {
  readonly heading: string;
  readonly text: ContextText;
}

export type ContextEntry =
  | (Entry & {
      readonly owner: "owner";
      readonly layer: "universal-way-of-thinking" | "situational-way-of-thinking";
    })
  | (Entry & {
      readonly owner: "organization";
      readonly layer: "purpose-context";
      readonly request: string;
      readonly question: string;
      readonly judgment: string;
      readonly reason: string;
    });

export interface ContextStore {
  append(entry: ContextEntry): Promise<string>;
}
