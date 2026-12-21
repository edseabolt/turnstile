/**
 * @fileoverview Agent-template drift guards. Guard 1: every
 * `{{key|default}}` inline default in `agents/*.md` equals the
 * `defaultConfig()` value for that key, so `src/config/config.ts` stays the
 * single source for defaults and a config-default change fails here until
 * the templates are re-defaulted. Also guards the single-copy layout:
 * `claude-code/agents` and `claude-code/skills` must stay symlinks to
 * `../agents` and `../skills` (no generated copies), and every installer
 * agent name must have a template in `agents/`. The vendored skills are
 * bound to the install manifest: every vendored `SKILL.md` body has a
 * matching `skills/` link entry in `install.json`, and vice versa.
 */

import { test } from "node:test"
import assert from "node:assert/strict"
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

import { defaultConfig } from "../../src/config/config.ts"
import { extractPlaceholders } from "../../src/render/template.ts"

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..")
const agentsDir = join(root, "agents")
const skillsDir = join(root, "skills")
const ccAgentsPath = join(root, "claude-code", "agents")
const ccSkillsPath = join(root, "claude-code", "skills")

/** Reads every agent template, keyed by file stem. */
function readTemplates(): Record<string, string> {
  return Object.fromEntries(
    readdirSync(agentsDir)
      .filter((f) => f.endsWith(".md"))
      .map((f) => [f.replace(/\.md$/, ""), readFileSync(join(agentsDir, f), "utf8")]),
  )
}

/** Lists the agent template stems in directory (readdir) order. */
function agentStems(dir: string): string[] {
  return readdirSync(dir)
    .filter((f) => f.endsWith(".md"))
    .map((f) => f.replace(/\.md$/, ""))
}

/** Lists the vendored skill names that carry a SKILL.md body one level deep. */
function skillBodyNames(): string[] {
  return readdirSync(skillsDir).filter((d) => existsSync(join(skillsDir, d, "SKILL.md")))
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

test("claude-code/agents is a symlink to ../agents", () => {
  const st = lstatSync(ccAgentsPath)
  assert.ok(st.isSymbolicLink(), "claude-code/agents must be a symlink, not copies")
  assert.equal(readlinkSync(ccAgentsPath), "../agents")
})

test("claude-code/skills is a symlink to ../skills", () => {
  const st = lstatSync(ccSkillsPath)
  assert.ok(st.isSymbolicLink(), "claude-code/skills must be a symlink, not copies")
  assert.equal(readlinkSync(ccSkillsPath), "../skills")
  // A dangling symlink (target renamed or removed) would load 0 skills
  // silently, so the target must resolve and carry the vendored bodies.
  assert.ok(
    existsSync(join(ccSkillsPath, "turnstile-init", "SKILL.md")),
    "claude-code/skills target must resolve to the vendored skills",
  )
  const skillBodies = skillBodyNames()
  assert.equal(skillBodies.length, 12, "skills/ must carry exactly 12 skill bodies one level deep")
})

test("every skills/ body has an install.json link entry and vice versa", () => {
  // A skill directory without a manifest entry would never install, and a
  // manifest entry without a body would fail the install at copy time, so
  // both directions must hold or the drift fails here.
  const install = JSON.parse(readFileSync(join(root, "install.json"), "utf8")) as {
    links: { src: string }[]
  }
  const manifestSkills = new Set(
    install.links
      .filter((e) => e.src.startsWith("skills/") && e.src.endsWith("/SKILL.md"))
      .map((e) => e.src.split("/")[1] ?? ""),
  )
  for (const name of skillBodyNames()) {
    assert.ok(manifestSkills.has(name), `skills/${name}/SKILL.md has no install.json link entry`)
  }
  for (const name of manifestSkills) {
    assert.ok(
      existsSync(join(skillsDir, name, "SKILL.md")),
      `install.json links skills/${name}/SKILL.md, which does not exist`,
    )
  }
})

test("every installer agent name has a template in agents/", () => {
  const install = readFileSync(join(root, "scripts", "install.mjs"), "utf8")
  const match = /const AGENT_NAMES = \[([^\]]+)\]/.exec(install)
  assert.ok(match, "AGENT_NAMES not found in scripts/install.mjs")
  const list = match[1] ?? ""
  const installerOrder = [...list.matchAll(/"([^"]+)"/g)].map((m) => m[1] as string)
  const stems = agentStems(agentsDir)
  for (const name of installerOrder) {
    assert.ok(stems.includes(name), `installer agent "${name}" has no agents/${name}.md template`)
  }
})

test("every agent template stem is a configured or installer agent name", () => {
  // Reverse direction of the installer pin: a template whose stem no
  // harness configures (CC's CONFIGURED_AGENT_NAMES, the installer's
  // AGENT_NAMES) would be dead weight, and deleting a configured template
  // (e.g. reviewer2) must fail here, not surface only as telemetry rows.
  const shim = readFileSync(join(root, "src", "adapter", "claude-code", "shim.ts"), "utf8")
  const configured = new Set([...shim.matchAll(/"([a-z0-9-]+)"/g)].map((m) => m[1] as string))
  const install = readFileSync(join(root, "scripts", "install.mjs"), "utf8")
  const list = /const AGENT_NAMES = \[([^\]]+)\]/.exec(install)?.[1] ?? ""
  for (const name of [...list.matchAll(/"([^"]+)"/g)].map((m) => m[1] as string)) {
    configured.add(name)
  }
  for (const stem of agentStems(agentsDir)) {
    assert.ok(
      configured.has(stem),
      `agents/${stem}.md is not a configured agent name in the shim or installer`,
    )
  }
})

test("reviewer templates scope re-review execution and test-runner pins the canonical marker", () => {
  // Both reviewer templates must keep the first-review instruction and the
  // re-review scoping protocol in the Pass 1 evidence bullet, and the
  // test-runner template must pin the canonical gate marker to its parser
  // source and validator. The templates are self-contained duplicates, so
  // the same assertions run against each copy to stop silent divergence.
  for (const name of ["reviewer", "reviewer2"]) {
    const text = readFileSync(join(agentsDir, `${name}.md`), "utf8")
    assert.match(text, /Run the relevant tests and type\/static checks yourself/)
    assert.match(text, /On a re-review round/)
    assert.match(text, /Scoping bounds re-execution, not verification depth/)
    assert.match(text, /run the full chain\./)
  }
  const tr = readFileSync(join(agentsDir, "test-runner.md"), "utf8")
  assert.match(tr, /canonical marker/)
  assert.match(tr, /src\/markers\/markers\.ts/)
  assert.match(tr, /scripts\/check-markers\.mjs/)
})
