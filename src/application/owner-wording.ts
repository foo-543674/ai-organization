/**
 * The language of the questions the server writes to the owner itself (ADR 0008 decision 8). The
 * server uses no LLM, so it has fixed wording for a few languages only.
 */
export type OwnerWording = "ja" | "en";

const JAPANESE = new Set(["japanese", "ja", "日本語"]);
const ENGLISH = new Set(["english", "en"]);

/**
 * The wording for the configured `ownerLanguage`: Japanese without one (as before), Japanese or
 * English by name, and English for any other language (`recognized` is then false, so the
 * server can say so once).
 */
export const ownerWordingOf = (
  ownerLanguage: string | undefined,
): { readonly wording: OwnerWording; readonly recognized: boolean } => {
  if (ownerLanguage === undefined) return { wording: "ja", recognized: true };
  const name = ownerLanguage.trim().toLowerCase();
  if (JAPANESE.has(name)) return { wording: "ja", recognized: true };
  if (ENGLISH.has(name)) return { wording: "en", recognized: true };
  return { wording: "en", recognized: false };
};
