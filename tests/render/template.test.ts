/**
 * @fileoverview Template engine tests: substitution over the inline default,
 * fallback to the inline default, the unknown-key-without-default throw,
 * pass-through of placeholder-free text, extraction for the drift guard, and
 * substitution inside fenced code blocks (documented behavior).
 */

import { test } from "node:test"
import assert from "node:assert/strict"

import { extractPlaceholders, renderTemplate } from "../../src/render/template.ts"

test("renderTemplate substitutes a configured value over the inline default", () => {
  assert.equal(
    renderTemplate("write to {{plansDir|.opencode/plans}}/x.md", { plansDir: "plans" }),
    "write to plans/x.md",
  )
})

test("renderTemplate falls back to the inline default", () => {
  assert.equal(renderTemplate("{{plansDir|.opencode/plans}}", {}), ".opencode/plans")
})

test("renderTemplate throws on an unknown key with no inline default", () => {
  assert.throws(() => renderTemplate("path: {{plansDir}}", {}), /plansDir/)
})

test("renderTemplate passes literal text without placeholders through", () => {
  const text = "no placeholders here\nnor here { or } alone"
  assert.equal(renderTemplate(text, {}), text)
})

test("renderTemplate substitutes inside a fenced code block", () => {
  const text = "```text\n{{plansDir|.opencode/plans}}\n```"
  assert.equal(renderTemplate(text, { plansDir: "p" }), "```text\np\n```")
})

test("renderTemplate treats an empty inline default as an empty fallback", () => {
  assert.equal(renderTemplate("a{{plansDir|}}b", {}), "ab")
})

test("extractPlaceholders returns occurrences in order with defaults", () => {
  assert.deepEqual(extractPlaceholders("{{a|x}} {{b}} {{a|y}}"), [
    { key: "a", defaultValue: "x" },
    { key: "b", defaultValue: "" },
    { key: "a", defaultValue: "y" },
  ])
})

test("extractPlaceholders returns an empty list for placeholder-free text", () => {
  assert.deepEqual(extractPlaceholders("plain"), [])
})
