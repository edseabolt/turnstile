/**
 * @fileoverview End-to-end write/edit-surface probe: registers the plugin
 * against a fake host and delivers v2.4.4-shaped events through the
 * registered `execute.before`/`execute.after` callbacks (the real host
 * delivery path). Covers the patch routing (issue #502): a red-gate parent's
 * patch edit is blocked by the hands-on gate, the per-target guards fire for
 * patch bodies, the after-surface adjacency rows carry the patch delivery,
 * and the write/edit-surface self-check journals its compat drift rows.
 */

import { test } from "node:test"
import assert from "node:assert/strict"
import * as fs from "node:fs"
import * as path from "node:path"

import { defaultConfig } from "../../src/config/config.ts"
import { turnstile } from "../../opencode/turnstile.ts"
import {
  callTool,
  isolatedEnv,
  journalEntries,
  makeFakeHost,
  tmpDir,
  type FakeHost,
} from "../support/helpers.ts"

/** A v2.4.4-shaped patch body updating one file. */
const PATCH_UPDATE =
  "*** Begin Patch\n*** Update File: /repo/src/x.ts\n@@\n-old\n+new\n*** End Patch"

/** A two-file patch body (neither target denylisted). */
const PATCH_MULTI =
  "*** Begin Patch\n*** Update File: /repo/src/a.ts\n*** Add File: /repo/src/b.ts\n+ok\n*** End Patch"

/**
 * Boots the plugin over a fake host in a temp project dir with a temp
 * metrics dir, mirroring the latch-races boot (the registered
 * `execute.before`/`after` callbacks are the delivery path under test).
 * @param config Injected turnstile config overrides.
 * @returns The host tables, metrics dir, and a cwd-restoring disposer.
 */
async function boot(
  config: Record<string, any> = {},
): Promise<{ h: FakeHost; metricsDir: string; restore: () => void }> {
  const project = tmpDir()
  fs.mkdirSync(path.join(project, ".opencode", "plans"), { recursive: true })
  const metricsDir = tmpDir()
  const h = makeFakeHost({ appVersion: "2.4.4" })
  const prev = process.cwd()
  process.chdir(project)
  const setup = turnstile(h.host, {
    env: isolatedEnv(metricsDir),
    config: { home: metricsDir, ...config },
  })
  const dispose = (await setup(h.host)) as () => void
  return {
    h,
    metricsDir,
    restore: (): void => {
      dispose()
      process.chdir(prev)
    },
  }
}

/** The `blocked` journal rows. */
function blocks(metricsDir: string): any[] {
  return journalEntries(metricsDir).filter((e) => e.type === "blocked")
}

/** The `compat` journal rows. */
function compatRows(metricsDir: string): any[] {
  return journalEntries(metricsDir).filter((e) => e.type === "compat")
}

/**
 * Asserts the callback rejects with the deliberate block error.
 * @param fn The delivery thunk.
 */
async function blocksWith(fn: () => Promise<void>): Promise<void> {
  await assert.rejects(fn, /BLOCKED by turnstile:/)
}

test("hands-on gate blocks a v2.4.4 patch edit on a red gate", async () => {
  const { h, metricsDir, restore } = await boot({ alwaysEnforce: true })
  try {
    await blocksWith(() =>
      callTool(h, "execute.before", {
        tool: "patch",
        sessionID: "p1",
        input: { patchText: PATCH_UPDATE },
      }),
    )
    const blocked = blocks(metricsDir).filter((e) => e.reason === "parent-hands-on")
    assert.equal(blocked.length, 1, "one hands-on block row")
    assert.equal(blocked[0].tool, "patch")
  } finally {
    restore()
  }
})

test("hands-on gate blocks a path-keyed write on a red gate", async () => {
  const { h, metricsDir, restore } = await boot({ alwaysEnforce: true })
  try {
    await blocksWith(() =>
      callTool(h, "execute.before", {
        tool: "write",
        sessionID: "p1",
        input: { path: "/repo/src/x.ts", content: "text" },
      }),
    )
    assert.equal(blocks(metricsDir).filter((e) => e.reason === "parent-hands-on").length, 1)
  } finally {
    restore()
  }
})

test("a patch touching a denylisted path is blocked entirely", async () => {
  const { h, metricsDir, restore } = await boot({
    alwaysEnforce: true,
    toolPolicy: { ...defaultConfig({}).toolPolicy, pathDeny: ["\\.env$"] },
  })
  try {
    await blocksWith(() =>
      callTool(h, "execute.before", {
        tool: "patch",
        sessionID: "p1",
        input: {
          patchText:
            "*** Begin Patch\n*** Update File: /repo/src/a.ts\n*** Delete File: /repo/.env\n*** End Patch",
        },
      }),
    )
    assert.ok(
      blocks(metricsDir).some((e) => e.reason === "tool-policy"),
      "the path-denylist block row lands",
    )
  } finally {
    restore()
  }
})

test("a patch whose added lines carry a secret is blocked under enforce", async () => {
  const { h, metricsDir, restore } = await boot({
    alwaysEnforce: true,
    secrets: { ...defaultConfig({}).secrets, writeGuard: "enforce" },
  })
  try {
    await blocksWith(() =>
      callTool(h, "execute.before", {
        tool: "patch",
        sessionID: "p1",
        input: {
          patchText:
            '*** Begin Patch\n*** Add File: /repo/src/k.ts\n+const key = "sk-abcdefghijklmnopqrstuvwx"\n*** End Patch',
        },
      }),
    )
    assert.ok(
      blocks(metricsDir).some((e) => e.reason === "secret-write"),
      "the secret-write block row lands",
    )
  } finally {
    restore()
  }
})

test("a clean multi-target patch proceeds on a green gate", async () => {
  const { h, metricsDir, restore } = await boot({ alwaysEnforce: false })
  try {
    await callTool(h, "execute.before", {
      tool: "patch",
      sessionID: "p1",
      input: { patchText: PATCH_MULTI },
    })
    assert.equal(blocks(metricsDir).length, 0, "no block rows")
  } finally {
    restore()
  }
})

test("a child patch dispatch journals the child-write adjacency row", async () => {
  const { h, metricsDir, restore } = await boot({ alwaysEnforce: false })
  try {
    await h.pushEvent({
      type: "session.created",
      properties: { sessionID: "c1", parentID: "p1", agent: "executor" },
    })
    await callTool(h, "execute.before", {
      tool: "patch",
      sessionID: "c1",
      agent: "executor",
      input: { patchText: PATCH_UPDATE },
    })
    const rows = journalEntries(metricsDir).filter((e) => e.type === "tool" && e.childWrite)
    assert.equal(rows.length, 1, "one childWrite row")
    assert.equal(rows[0]?.tool, "patch")
    assert.equal(rows[0]?.path, "/repo/src/x.ts")
  } finally {
    restore()
  }
})

test("a parent patch over a child-written path journals prov:override normalized to write", async () => {
  const { h, metricsDir, restore } = await boot({ alwaysEnforce: false })
  try {
    await h.pushEvent({
      type: "session.created",
      properties: { sessionID: "c1", parentID: "p1", agent: "executor" },
    })
    await callTool(h, "execute.before", {
      tool: "patch",
      sessionID: "c1",
      agent: "executor",
      input: { patchText: PATCH_UPDATE },
    })
    await callTool(h, "execute.before", {
      tool: "patch",
      sessionID: "p1",
      input: { patchText: PATCH_UPDATE },
    })
    await callTool(h, "execute.after", {
      tool: "patch",
      sessionID: "p1",
      input: { patchText: PATCH_UPDATE },
    })
    const overrides = journalEntries(metricsDir).filter((e) => e.type === "prov:override")
    assert.equal(overrides.length, 1, "one prov:override row")
    assert.equal(overrides[0]?.tool, "write", "a patch normalizes to write in the entry")
    assert.equal(overrides[0]?.path, "/repo/src/x.ts")
  } finally {
    restore()
  }
})

test("self-check: a non-string tool name is skipped silently", async () => {
  const { h, metricsDir, restore } = await boot({ alwaysEnforce: false })
  try {
    await callTool(h, "execute.after", { tool: 42, sessionID: "p1", input: { path: "/repo/a" } })
    await callTool(h, "execute.after", { sessionID: "p1", input: { path: "/repo/a" } })
    assert.equal(compatRows(metricsDir).length, 0, "no compat rows for a non-string tool")
  } finally {
    restore()
  }
})

test("a patch with no parseable headers journals the misconfiguration telemetry", async () => {
  const { h, metricsDir, restore } = await boot({ alwaysEnforce: true })
  try {
    await callTool(h, "execute.before", {
      tool: "patch",
      sessionID: "p1",
      input: { patchText: "*** Begin Patch\n*** End Patch" },
    })
    const errors = journalEntries(metricsDir).filter((e) => e.type === "error")
    assert.ok(
      errors.some((e) => String(e.error).includes("write/edit carried no target path")),
      "the absent-target misconfiguration row lands",
    )
    assert.ok(
      errors.some((e) => String(e.error).includes("hands-on gate carried no target path")),
      "the ladder's absent-target row lands",
    )
    assert.equal(blocks(metricsDir).length, 0, "an unusable target fails open, never blocks")
  } finally {
    restore()
  }
})

test("self-check: silence past the threshold journals exactly one compat row", async () => {
  const { h, metricsDir, restore } = await boot({ alwaysEnforce: false })
  try {
    for (let i = 0; i < 25; i++) {
      await callTool(h, "execute.after", {
        tool: "grep",
        sessionID: "p1",
        input: { pattern: "x" },
      })
    }
    const silent = compatRows(metricsDir).filter((e) => e.event === "write-edit-surface-silent")
    assert.equal(silent.length, 1, "exactly one silent-surface row")
    assert.equal(silent[0].seen, 25)
    // A write/edit-class event resets the window; no further rows journal.
    await callTool(h, "execute.after", {
      tool: "edit",
      sessionID: "p1",
      input: { filePath: "/repo/src/x.ts", newString: "n" },
    })
    for (let i = 0; i < 25; i++) {
      await callTool(h, "execute.after", {
        tool: "grep",
        sessionID: "p1",
        input: { pattern: "x" },
      })
    }
    assert.equal(
      compatRows(metricsDir).filter((e) => e.event === "write-edit-surface-silent").length,
      1,
      "still exactly one silent-surface row",
    )
  } finally {
    restore()
  }
})

test("self-check: below the threshold no silent row journals", async () => {
  const { h, metricsDir, restore } = await boot({ alwaysEnforce: false })
  try {
    for (let i = 0; i < 5; i++) {
      await callTool(h, "execute.after", {
        tool: "grep",
        sessionID: "p1",
        input: { pattern: "x" },
      })
    }
    assert.equal(compatRows(metricsDir).length, 0)
  } finally {
    restore()
  }
})

test("self-check: an unknown write-like tool journals once per name", async () => {
  const { h, metricsDir, restore } = await boot({ alwaysEnforce: false })
  try {
    for (let i = 0; i < 2; i++) {
      await callTool(h, "execute.after", {
        tool: "frobnicate",
        sessionID: "p1",
        input: { patchText: PATCH_UPDATE },
      })
    }
    // A known non-write tool with file-ish input stays silent.
    await callTool(h, "execute.after", {
      tool: "bash",
      sessionID: "p1",
      input: { command: "echo hi", path: "ignored" },
    })
    const unknown = compatRows(metricsDir).filter((e) => e.event === "unknown-write-like-tool")
    assert.equal(unknown.length, 1, "one row per distinct name")
    assert.equal(unknown[0].tool, "frobnicate")
  } finally {
    restore()
  }
})
