/**
 * @fileoverview Template boundary: pure `{{key|default}}` placeholder
 * substitution for the per-harness agent renderer. No fs I/O and no
 * frontmatter knowledge; callers own reading templates and supplying values.
 * An unknown key with no inline default throws, so a typo can never ship as
 * literal braces in a rendered agent definition.
 */

/** Substitution values keyed by placeholder name (e.g. `plansDir`). */
export type TemplateValues = Record<string, string>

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

/**
 * Substitutes every `{{key|default}}` placeholder: the value for `key` when
 * present, otherwise the inline default. A placeholder whose key is absent
 * from the values and carries no inline default throws, so a typo can never
 * render as literal braces. Placeholders inside fenced code blocks are
 * substituted too (documented behavior; no current template shows literal
 * brace syntax).
 * @param text The template text.
 * @param values The substitution values.
 * @returns The rendered text.
 * @throws When a placeholder has no value and no inline default.
 */
export function renderTemplate(text: string, values: TemplateValues): string {
  return text.replace(PLACEHOLDER_RE, (_match: string, key: string, def: string | undefined) => {
    const value = Object.hasOwn(values, key) ? (values[key] as string) : def
    if (value === undefined) {
      throw new Error(`renderTemplate: no value and no inline default for placeholder "${key}"`)
    }
    return value
  })
}
