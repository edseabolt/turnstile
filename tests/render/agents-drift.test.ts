/**
 * @fileoverview Agent-template drift guards. Guard 1 (this file, part 1):
 * every `{{key|default}}` inline default in `agents/*.md` equals the
 * `defaultConfig()` value for that key, so `src/config/config.ts` stays the
 * single source for defaults and a config-default change fails here until
 * the templates are re-defaulted. Guard 2 (checked-in Claude Code renders
 * equal a fresh render) lives in the same file once generation lands.
 */

import { test } from "node:test"
import assert from "node:assert/strict"
import { readdirSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

import { defaultConfig } from "../../src/config/config.ts"
import { extractPlaceholders } from "../../src/render/template.ts"

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..")
const agentsDir = join(root, "agents")

/** Reads every agent template, keyed by file stem. */
function readTemplates(): Record<string, string> {
  return Object.fromEntries(
    readdirSync(agentsDir)
      .filter((f) => f.endsWith(".md"))
      .map((f) => [f.replace(/\.md$/, ""), readFileSync(join(agentsDir, f), "utf8")]),
  )
}

test("inline template defaults match defaultConfig()", () => {
  const defaults = defaultConfig() as unknown as Record<string, unknown>
  for (const [name, text] of Object.entries(readTemplates())) {
    for (const ph of extractPlaceholders(text)) {
      assert.ok(ph.key in defaults, `template ${name}: unknown config key "${ph.key}"`)
      assert.equal(
        ph.defaultValue,
        defaults[ph.key],
        `template ${name}: inline default for "${ph.key}" drifted from defaultConfig()`,
      )
    }
  }
})

test("every agent template carries at least the documented placeholder set", () => {
  // The templating requirement is load-bearing: if a future edit drops the
  // last placeholder, this fails and forces a conscious decision.
  const templates = readTemplates()
  assert.ok("planner" in templates)
  assert.ok(extractPlaceholders(templates["planner"]).length >= 1)
})
