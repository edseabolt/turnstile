/**
 * @fileoverview Renderer composition: template lookup, placeholder
 * substitution, and the per-harness frontmatter transform, producing ordered
 * `{name, text}` records. Pure with respect to the filesystem: callers (the
 * CLI and the tests) read the template texts and pass them in, so the
 * boundary stays host-free.
 */

import { renderTemplate, type TemplateValues } from "./template.ts"
import { transformFrontmatter, type HarnessId } from "./harness.ts"

/**
 * The rendered agent definitions, in canonical order. The six pipeline
 * agents lead in the same order as `AGENT_NAMES` in `scripts/install.mjs`
 * (the model-config printer's canonical order); the two auxiliary
 * definitions follow. A drift test pins the six-name prefix against the
 * installer list.
 */
export const AGENT_NAMES: readonly string[] = [
  "planner",
  "plan-reviewer",
  "executor",
  "test-runner",
  "reviewer",
  "debugger",
  "reviewer2",
  "requirements",
]

/** One rendered agent definition. */
export interface RenderedAgent {
  /** The agent name (also the output file stem). */
  name: string
  /** The full rendered definition text. */
  text: string
}

/**
 * Renders one agent definition for a harness. OpenCode output is the
 * template unchanged: the shipped OpenCode artifact is the template itself
 * (the inline-default placeholder syntax names the key and its default right
 * in the text), so the install flow never consumes generated files. Claude
 * Code output substitutes the values and rebuilds the frontmatter.
 * @param name The agent name (must be in {@link AGENT_NAMES}).
 * @param harness The target harness.
 * @param values The substitution values (used for Claude Code only).
 * @param templateText The agent's template text (read by the caller).
 * @returns The rendered record.
 * @throws When the name is unknown, a placeholder has no value and no
 *     default, or the frontmatter transform fails.
 */
export function renderAgent(
  name: string,
  harness: HarnessId,
  values: TemplateValues,
  templateText: string,
): RenderedAgent {
  if (!AGENT_NAMES.includes(name)) {
    throw new Error(`renderAgent: unknown agent name "${name}"`)
  }
  if (harness === "opencode") return { name, text: templateText }
  return { name, text: transformFrontmatter(name, renderTemplate(templateText, values)) }
}

/**
 * Renders every agent definition for a harness, in {@link AGENT_NAMES} order.
 * @param harness The target harness.
 * @param values The substitution values.
 * @param templates The template texts keyed by agent name (read by the
 *     caller); every name in {@link AGENT_NAMES} must be present.
 * @returns The rendered records in canonical order.
 * @throws When a template is missing or any single render fails.
 */
export function renderAllAgents(
  harness: HarnessId,
  values: TemplateValues,
  templates: Record<string, string>,
): RenderedAgent[] {
  return AGENT_NAMES.map((name) => {
    const templateText = templates[name]
    if (templateText === undefined) {
      throw new Error(`renderAllAgents: missing template for agent "${name}"`)
    }
    return renderAgent(name, harness, values, templateText)
  })
}
