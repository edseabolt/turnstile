/**
 * @fileoverview Renderer composition tests: the frontmatter transform
 * (OpenCode identity, CC name/description block with the body preserved
 * byte-for-byte, error branches), canonical ordering with the six-name
 * prefix pinned against `AGENT_NAMES` in `scripts/install.mjs`, and the
 * unknown-agent / missing-template throws.
 */

import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

import { renderAgent, renderAllAgents, AGENT_NAMES } from "../../src/render/render.ts"

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..")

const TEMPLATE = [
  "---",
  "description: Does the thing",
  "mode: subagent",
  "permissions:",
  '  - { action: edit, resource: "*", effect: deny }',
  "---",
  "Body with {{plansDir|.opencode/plans}}.",
].join("\n")

test("renderAgent for opencode returns the template unchanged (identity)", () => {
  // The shipped OpenCode artifact is the template itself: placeholders stay,
  // so the install flow never consumes generated files.
  assert.deepEqual(renderAgent("planner", "opencode", { plansDir: "plans" }, TEMPLATE), {
    name: "planner",
    text: TEMPLATE,
  })
})

test("renderAgent for claude-code strips opencode frontmatter and keeps the body", () => {
  const rendered = renderAgent("planner", "claude-code", {}, TEMPLATE)
  assert.equal(
    rendered.text,
    [
      "---",
      "name: planner",
      "description: Does the thing",
      "---",
      "Body with .opencode/plans.",
    ].join("\n"),
  )
})

test("renderAgent substitutes configured values before the frontmatter transform", () => {
  const rendered = renderAgent("planner", "claude-code", { plansDir: "plans" }, TEMPLATE)
  assert.equal(
    rendered.text,
    ["---", "name: planner", "description: Does the thing", "---", "Body with plans."].join("\n"),
  )
})

test("renderAgent throws on an unknown agent name", () => {
  assert.throws(() => renderAgent("nobody", "opencode", {}, TEMPLATE), /unknown agent name/)
})

test("renderAgent throws when the template has no frontmatter", () => {
  assert.throws(
    () => renderAgent("planner", "claude-code", {}, "no frontmatter"),
    /no frontmatter block/,
  )
})

test("renderAgent throws when the frontmatter has no description", () => {
  assert.throws(
    () => renderAgent("planner", "claude-code", {}, "---\nmode: subagent\n---\nbody"),
    /no description field/,
  )
})

test("renderAllAgents renders every agent in canonical order", () => {
  const templates = Object.fromEntries(AGENT_NAMES.map((n) => [n, TEMPLATE]))
  const rendered = renderAllAgents("opencode", {}, templates)
  assert.deepEqual(
    rendered.map((r) => r.name),
    AGENT_NAMES,
  )
})

test("renderAllAgents throws on a missing template", () => {
  const templates = Object.fromEntries(AGENT_NAMES.slice(1).map((n) => [n, TEMPLATE]))
  assert.throws(() => renderAllAgents("opencode", {}, templates), /missing template/)
})

test("the six pipeline agent names lead in the installer's canonical order", () => {
  const install = readFileSync(join(root, "scripts", "install.mjs"), "utf8")
  const match = /const AGENT_NAMES = \[([^\]]+)\]/.exec(install)
  assert.ok(match, "AGENT_NAMES not found in scripts/install.mjs")
  const list = match[1] ?? ""
  const installerOrder = [...list.matchAll(/"([^"]+)"/g)].map((m) => m[1] as string)
  assert.deepEqual(AGENT_NAMES.slice(0, installerOrder.length), installerOrder)
})
