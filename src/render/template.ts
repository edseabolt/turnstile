/**
 * @fileoverview Template boundary: pure `{{key|default}}` placeholder-syntax
 * parser for the agent templates. No fs I/O and no frontmatter knowledge.
 * Nothing substitutes placeholders at build or runtime: both harnesses consume
 * the raw templates. The parser exists so the drift guard can verify every
 * inline default against `defaultConfig()`, keeping `src/config/config.ts`
 * the single source for the default values.
 */

/** One parsed `{{key|default}}` occurrence. */
export interface Placeholder {
  /** The placeholder key. */
  key: string
  /** The inline fallback used when `key` is absent from the values. */
  defaultValue: string
}

/** Matches one `{{key|default}}` placeholder; `default` is optional. */
const PLACEHOLDER_RE = /\{\{([A-Za-z][A-Za-z0-9]*)(?:\|([^}]*))?\}\}/g

/**
 * Extracts every placeholder occurrence in template order (duplicates kept).
 * @param text The template text.
 * @returns The parsed placeholders.
 */
export function extractPlaceholders(text: string): Placeholder[] {
  return [...text.matchAll(PLACEHOLDER_RE)].map((m) => ({
    key: m[1] as string,
    defaultValue: m[2] ?? "",
  }))
}
