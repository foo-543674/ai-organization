import { err, ok, type Result } from "./result.js";

declare const brand: unique symbol;

/** What an agent reports as the outcome of a task: the artifact itself or where to find it. */
export type ArtifactText = string & { readonly [brand]: "ArtifactText" };

export interface InvalidArtifactText {
  readonly kind: "invalid-artifact-text";
  readonly reason: "empty" | "too-long";
}

export const ARTIFACT_TEXT_MAX_LENGTH = 20000;

export const parseArtifactText = (raw: string): Result<ArtifactText, InvalidArtifactText> => {
  const value = raw.trim();
  if (value.length === 0) return err({ kind: "invalid-artifact-text", reason: "empty" });
  if (value.length > ARTIFACT_TEXT_MAX_LENGTH) {
    return err({ kind: "invalid-artifact-text", reason: "too-long" });
  }
  return ok(value as ArtifactText);
};
