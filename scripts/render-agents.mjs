#!/usr/bin/env node
/**
 * Renders the pipeline agent definitions for the Claude Code harness:
 * reads the `agents/*.md` templates, substitutes the `{{key|default}}`
 * placeholders with `defaultConfig()` values, transforms the frontmatter to
 * the CC subagent contract, and writes `claude-code/agents/<name>.md`.
 * Checked-in output is drift-guarded by tests/render/agents-drift.test.ts,
 * so a template or renderer change must be followed by re-running this
 * script. Outside the coverage gate, like the other scripts/ CLIs.
 *
 * CLI: `npm run render:agents`
 * (node --experimental-strip-types scripts/render-agents.mjs).
 */

import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const root = join(dirname(fileURLToPath(import.meta.url)), "..")
const agentsDir = join(root, "agents")
const outDir = join(root, "claude-code", "agents")

/** Imports a repo-relative TypeScript module (the process runs with type stripping). */
async function importTs(spec) {
  return import(pathToFileURL(join(root, spec)).href)
}

const { renderAllAgents } = await importTs("src/render/render.ts")
const { defaultConfig } = await importTs("src/config/config.ts")

const templates = Object.fromEntries(
  readdirSync(agentsDir)
    .filter((f) => f.endsWith(".md"))
    .map((f) => [f.replace(/\.md$/, ""), readFileSync(join(agentsDir, f), "utf8")]),
)

const rendered = renderAllAgents("claude-code", defaultConfig(), templates)

mkdirSync(outDir, { recursive: true })
for (const agent of rendered) {
  writeFileSync(join(outDir, `${agent.name}.md`), agent.text)
}
console.log(
  `render-agents: wrote ${rendered.length} Claude Code agent definitions to claude-code/agents/`,
)
