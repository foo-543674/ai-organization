import type { ContextText } from "../domain/context-text.js";

export type ContextEntry =
  | {
      readonly owner: "owner";
      readonly layer: "universal-way-of-thinking" | "situational-way-of-thinking";
      readonly addedAt: Date;
      readonly text: ContextText;
    }
  | {
      readonly owner: "organization";
      readonly heading: string;
      readonly text: ContextText;
      readonly layer: "purpose-context";
      readonly request: string;
      readonly question: string;
      readonly judgment: string;
      readonly reason: string;
    };

export interface ContextStore {
  append(entry: ContextEntry): Promise<{ readonly location: string; readonly appended: string }>;
}
