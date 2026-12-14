import { err, ok, type Result } from "./result.js";

declare const brand: unique symbol;

/** What the owner asked the organization to do, as given at the single entry point. */
export type RequestText = string & { readonly [brand]: "RequestText" };

export interface InvalidRequestText {
  readonly kind: "invalid-request-text";
  readonly reason: "empty" | "too-long";
}

export const REQUEST_TEXT_MAX_LENGTH = 4000;

export const parseRequestText = (raw: string): Result<RequestText, InvalidRequestText> => {
  const value = raw.trim();
  if (value.length === 0) return err({ kind: "invalid-request-text", reason: "empty" });
  if (value.length > REQUEST_TEXT_MAX_LENGTH) {
    return err({ kind: "invalid-request-text", reason: "too-long" });
  }
  return ok(value as RequestText);
};
