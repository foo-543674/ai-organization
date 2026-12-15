import { err, ok, type Result } from "./result.js";

declare const brand: unique symbol;

export type ContextText = string & { readonly [brand]: "ContextText" };

export interface InvalidContextText {
  readonly kind: "invalid-context-text";
  readonly reason: "empty" | "too-long";
}

export const CONTEXT_TEXT_MAX_LENGTH = 20_000;

export const parseContextText = (raw: string): Result<ContextText, InvalidContextText> => {
  const value = raw.trim();
  if (value.length === 0) return err({ kind: "invalid-context-text", reason: "empty" });
  if (value.length > CONTEXT_TEXT_MAX_LENGTH) {
    return err({ kind: "invalid-context-text", reason: "too-long" });
  }
  return ok(value as ContextText);
};
