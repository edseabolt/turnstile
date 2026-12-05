/**
 * @fileoverview Unit tests for the tool-name normalization boundary
 * (`src/hooks/tool-normalize.ts`): the tool-class predicates and the
 * apply-patch parsers (`patchTargets`, `patchAddedLines`) plus the
 * event-level `writeEditTargets`/`writeEditSecretPayload` extractions.
 */

import { test } from "node:test"
import assert from "node:assert/strict"

import {
  isBashTool,
  isTaskTool,
  isWriteEditTool,
  patchAddedLines,
  patchTargets,
  writeEditSecretPayload,
  writeEditTargets,
} from "../../src/hooks/tool-normalize.ts"
import type { ToolHookEvent } from "../../src/util/types.ts"

/** A v2.4.4-shaped multi-file patch body (update + add + delete). */
const MULTI_PATCH =
  "*** Begin Patch\n" +
  "*** Update File: src/a.ts\n" +
  "@@\n-old\n+new\n" +
  "*** Add File: src/b.ts\n" +
  "+content\n" +
  "*** Delete File: src/c.ts\n" +
  "*** End Patch"

test("isWriteEditTool: true for write, edit, patch, and apply_patch", () => {
  for (const tool of ["write", "edit", "patch", "apply_patch"]) {
    assert.equal(isWriteEditTool(tool), true, tool)
  }
})

test("isWriteEditTool: false for other tools and non-strings", () => {
  for (const tool of ["grep", "glob", "bash", "task", "", undefined, 7]) {
    assert.equal(isWriteEditTool(tool), false, String(tool))
  }
})

test("isBashTool: true only for bash and shell", () => {
  assert.equal(isBashTool("bash"), true)
  assert.equal(isBashTool("shell"), true)
  assert.equal(isBashTool("Bash"), false)
  assert.equal(isBashTool("write"), false)
  assert.equal(isBashTool(undefined), false)
})

test("isTaskTool: true only for task and subagent", () => {
  assert.equal(isTaskTool("task"), true)
  assert.equal(isTaskTool("subagent"), true)
  assert.equal(isTaskTool("read"), false)
  assert.equal(isTaskTool(42), false)
})

test("patchTargets parses Add/Update/Delete headers in order, deduped", () => {
  assert.deepEqual(patchTargets(MULTI_PATCH), ["src/a.ts", "src/b.ts", "src/c.ts"])
  assert.deepEqual(patchTargets("*** Update File: x.ts\n*** Update File: x.ts"), ["x.ts"])
})

test("patchTargets pairs a Move to rename target with the preceding Update File", () => {
  const body =
    "*** Begin Patch\n*** Update File: old.ts\n*** Move to: new.ts\n@@\n-old\n+new\n*** End Patch"
  assert.deepEqual(patchTargets(body), ["old.ts", "new.ts"])
})

test("patchTargets parses CRLF headers and trims captured paths", () => {
  // A CRLF body must not silently drop targets: the header lines end in \r.
  assert.deepEqual(patchTargets("*** Update File: /repo/.env\r\n*** Add File: x\r\n"), [
    "/repo/.env",
    "x",
  ])
  // Trailing whitespace in a header must not survive into the target (a raw
  // "x " would bypass a denylist rule that regex-tests the path string).
  assert.deepEqual(patchTargets("*** Update File: /repo/.env \n*** Delete File: y\t\n"), [
    "/repo/.env",
    "y",
  ])
  assert.deepEqual(patchTargets("*** Update File: old.ts\r\n*** Move to: new.ts\r\n"), [
    "old.ts",
    "new.ts",
  ])
})

test("patchTargets handles a mixed-CRLF multi-target patch", () => {
  const body =
    "*** Begin Patch\r\n" +
    "*** Update File: src/a.ts\r\n" +
    "@@\n-old\n+new\n" +
    "*** Add File: src/b.ts\n" +
    "+content\r\n" +
    "*** Delete File: src/c.ts\r\n" +
    "*** End Patch"
  assert.deepEqual(patchTargets(body), ["src/a.ts", "src/b.ts", "src/c.ts"])
})

test("patchTargets: absent, non-string, and empty patchText yield []", () => {
  assert.deepEqual(patchTargets(undefined), [])
  assert.deepEqual(patchTargets(42), [])
  assert.deepEqual(patchTargets(""), [])
  assert.deepEqual(patchTargets("*** Begin Patch\n*** End Patch"), [])
})

test("patchAddedLines keeps + body lines and excludes +++ headers", () => {
  const body = "*** Begin Patch\n*** Update File: a.ts\n+++ a.ts\n+one\n two\n+two\n*** End Patch"
  assert.equal(patchAddedLines(body), "+one\n+two")
})

test('patchAddedLines: absent, non-string, and empty patchText yield ""', () => {
  assert.equal(patchAddedLines(undefined), "")
  assert.equal(patchAddedLines({}), "")
  assert.equal(patchAddedLines(""), "")
})

test("writeEditTargets: filePath, path, patch, and none", () => {
  assert.deepEqual(writeEditTargets({ tool: "write", input: { filePath: "/a.ts" } }), ["/a.ts"])
  assert.deepEqual(writeEditTargets({ tool: "edit", input: { path: "/b.ts" } }), ["/b.ts"])
  assert.deepEqual(writeEditTargets({ tool: "patch", input: { patchText: MULTI_PATCH } }), [
    "src/a.ts",
    "src/b.ts",
    "src/c.ts",
  ])
  // The raw value is preserved (possibly absent) so the guards keep
  // journaling their empty-input misconfiguration telemetry.
  assert.deepEqual(writeEditTargets({ tool: "write", input: {} }), [undefined])
  assert.deepEqual(writeEditTargets({} as ToolHookEvent), [undefined])
})

test("writeEditSecretPayload: content, then newString, then patch added lines", () => {
  assert.equal(writeEditSecretPayload({ tool: "write", input: { content: "c" } }), "c")
  assert.equal(writeEditSecretPayload({ tool: "edit", input: { newString: "n" } }), "n")
  const patch = { tool: "patch", input: { patchText: "*** Add File: a\n+secret" } }
  assert.equal(writeEditSecretPayload(patch), "+secret")
  assert.equal(writeEditSecretPayload({ tool: "write", input: {} }), undefined)
})
