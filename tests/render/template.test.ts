/**
 * @fileoverview Template parser tests: extraction of `{{key|default}}`
 * occurrences in order with defaults, and pass-through of placeholder-free
 * text. Nothing substitutes placeholders; the parser exists for the drift
 * guard.
 */

import { test } from "node:test"
import assert from "node:assert/strict"

import { extractPlaceholders } from "../../src/render/template.ts"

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
