/**
 * @fileoverview Harness boundary: harness ids and the per-harness frontmatter
 * transform for the agent renderer. Pure: text in, text out; no fs I/O. The
 * Claude Code subagent frontmatter contract (a `name`/`description` YAML
 * block; extra keys tolerated, OpenCode's `mode`/`permissions` meaningless)
 * was verified empirically against the pinned CLI (2.1.334) via
 * `claude --plugin-dir … plugin details`, which lists the agent when the
 * block carries `name` and `description`.
 */

/** Supported harness ids for agent rendering. */
export type HarnessId = "opencode" | "claude-code"

/** Every harness id, for exhaustive iteration. */
export const HARNESS_IDS: readonly HarnessId[] = ["opencode", "claude-code"]

/**
 * Splits an agent definition into its OpenCode frontmatter fields and the
 * body. The frontmatter is the leading `---` fenced block; fields are its
 * non-`---` lines.
 * @param text The agent definition text.
 * @returns The field lines and the body (everything after the closing fence),
 *     or `null` when no frontmatter block is present.
 */
export function parseFrontmatter(text: string): { fields: string[]; body: string } | null {
  const match = /^---\n([\s\S]*?)\n---\n/.exec(text)
  if (match === null) return null
  return { fields: (match[1] as string).split("\n"), body: text.slice(match[0].length) }
}

/**
 * Extracts a scalar `key: value` field's value from frontmatter field lines.
 * @param fields The frontmatter field lines.
 * @param key The field key.
 * @returns The trimmed value, or `null` when the key is absent.
 */
export function frontmatterValue(fields: string[], key: string): string | null {
  const prefix = `${key}: `
  const line = fields.find((l) => l.startsWith(prefix))
  return line === undefined ? null : line.slice(prefix.length).trim()
}

/**
 * Transforms an OpenCode agent definition's frontmatter for Claude Code (the
 * OpenCode harness needs no transform: its shipped artifact is the template
 * itself). Strips the OpenCode-only `mode`/`permissions` fields and emits the
 * CC subagent block: `name` (the agent name) and `description` (carried over
 * from the template); the body is preserved byte-for-byte.
 * @param agentName The agent name (becomes the CC `name` field).
 * @param text The template text with OpenCode frontmatter.
 * @returns The Claude Code agent definition text.
 * @throws When the template has no frontmatter or no description (CC needs
 *     both to register the subagent).
 */
export function transformFrontmatter(agentName: string, text: string): string {
  const parsed = parseFrontmatter(text)
  if (parsed === null) {
    throw new Error(`transformFrontmatter: agent "${agentName}" has no frontmatter block`)
  }
  const description = frontmatterValue(parsed.fields, "description")
  if (description === null) {
    throw new Error(`transformFrontmatter: agent "${agentName}" has no description field`)
  }
  return `---\nname: ${agentName}\ndescription: ${description}\n---\n${parsed.body}`
}
