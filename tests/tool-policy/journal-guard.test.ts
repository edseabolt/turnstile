/**
 * @fileoverview Journal protected-class tests: the guard boundary
 * (`guardJournalPath` / `guardJournalBashWrite` over `createToolPolicy` with
 * a capturing journaler bound to a real metrics-dir layout) covering the
 * master switch, the write/edit arm, the write-shaped bash arm, read-only
 * bash staying allowed, and the off switch compiling no rules.
 */

import { test } from "node:test"
import assert from "node:assert/strict"
import * as path from "node:path"

import { BlockError } from "../../src/gates/gates.ts"
import { defaultConfig } from "../../src/config/config.ts"
import { createToolPolicy, type ToolPolicy } from "../../src/tool-policy/tool-policy.ts"
import { createHooksCore, type TurnstileContext } from "../../src/hooks/hooks-core.ts"
import type { Journaler } from "../../src/journal/journal.ts"
import type { TurnstileConfig, TurnstileToolPolicy } from "../../src/util/types.ts"
import {
  isolatedEnv,
  journalEntries,
  stubStore,
  testJournaler,
  tmpDir,
} from "../support/helpers.ts"

/** The shared journal file name inside a metrics dir. */
const JOURNAL = path.join("opencode", "turnstile.jsonl")

/**
 * Builds a capturing Journaler bound to a real temp metrics-dir layout.
 * @param metricsDir The temp metrics dir.
 * @returns The journaler plus the captured entries.
 */
function captureJournaler(metricsDir: string): { journaler: Journaler; entries: any[] } {
  const entries: any[] = []
  const journaler: Journaler = {
    bindAnchorSinks() {},
    anchor() {},
    async anchorAsync() {},
    queueAnchorRefs(): void {},
    store: stubStore(),
    harness: "opencode",
    journalPath: path.join(metricsDir, JOURNAL),
    journal(entry) {
      entries.push({ ...entry })
    },
    traceEvent() {},
  }
  return { journaler, entries }
}

/**
 * Builds a policy over the full default config with optional `toolPolicy`
 * overrides, bound to a real temp metrics-dir layout.
 * @param overrides The `toolPolicy` overrides.
 * @returns The policy, its journaled entries, and the metrics dir.
 */
function makePolicy(overrides: Partial<TurnstileToolPolicy> = {}): {
  policy: ToolPolicy
  entries: any[]
  metricsDir: string
} {
  const metricsDir = tmpDir()
  const { journaler, entries } = captureJournaler(metricsDir)
  const cfg: TurnstileConfig = {
    ...defaultConfig({}),
    toolPolicy: { ...defaultConfig({}).toolPolicy, ...overrides },
  }
  return { policy: createToolPolicy(cfg, journaler), entries, metricsDir }
}

/** Asserts the next call does not throw (allow path). */
function allow(fn: () => void): void {
  assert.doesNotThrow(fn)
}

/** Asserts the next call throws the deliberate `BlockError`. */
function blocks(fn: () => void): void {
  assert.throws(fn, (e: unknown) => e instanceof BlockError)
}

test("a write into the metrics directory is blocked", () => {
  const { policy, entries, metricsDir } = makePolicy()
  blocks(() => policy.guardJournalPath("write", path.join(metricsDir, "opencode", "x"), "s1"))
  blocks(() => policy.guardJournalPath("write", path.join(metricsDir, JOURNAL), "s1"))
  blocks(() =>
    policy.guardJournalPath(
      "edit",
      path.join(metricsDir, "opencode", "sessions", "p1.jsonl"),
      "s1",
    ),
  )
  const blocked = entries.find((entry) => entry.reason === "journal-guard")
  assert.ok(blocked, "the block row journals")
  assert.equal(blocked.type, "blocked")
  assert.equal(blocked.list, "journalGuard")
})

test("a similarly-named directory outside the metrics dir is allowed", () => {
  const { policy, metricsDir } = makePolicy()
  allow(() => policy.guardJournalPath("write", metricsDir + "-other/turnstile.jsonl", "s1"))
})

test("write-shaped bash targeting the journal is blocked; reads stay allowed", () => {
  const { policy, entries, metricsDir } = makePolicy()
  const journal = path.join(metricsDir, JOURNAL)
  blocks(() => policy.guardJournalBashWrite("bash", `echo forged >> ${journal}`, "s1"))
  allow(() => policy.guardJournalBashWrite("bash", `cat ${journal}`, "s1"))
  allow(() => policy.guardJournalBashWrite("bash", `tail -20 ${journal}`, "s1"))
  assert.ok(
    entries.find((entry) => entry.reason === "journal-guard"),
    "the block row journals",
  )
})

test("journalGuard: false compiles no journal rules and allows the writes", () => {
  const { policy, entries, metricsDir } = makePolicy({ journalGuard: false })
  allow(() => policy.guardJournalPath("write", path.join(metricsDir, JOURNAL), "s1"))
  allow(() =>
    policy.guardJournalBashWrite("bash", `echo x > ${path.join(metricsDir, JOURNAL)}`, "s1"),
  )
  assert.equal(
    entries.find((entry) => entry.reason === "journal-guard"),
    undefined,
  )
})

test("an absent or non-string path is a no-op (no misconfiguration journal)", () => {
  const { policy, entries } = makePolicy()
  allow(() => policy.guardJournalPath("write", undefined, "s1"))
  allow(() => policy.guardJournalPath("write", 42, "s1"))
  assert.equal(entries.length, 0)
})

test("a non-string or empty bash command is a no-op", () => {
  const { policy, entries } = makePolicy()
  allow(() => policy.guardJournalBashWrite("bash", 42, "s1"))
  allow(() => policy.guardJournalBashWrite("bash", "", "s1"))
  assert.equal(entries.length, 0)
})

test("a heredoc body line is never a write target", () => {
  const { policy, entries, metricsDir } = makePolicy()
  const journal = path.join(metricsDir, JOURNAL)
  const command = `cat > notes.txt <<EOF\necho x > ${journal}\nEOF`
  allow(() => policy.guardJournalBashWrite("bash", command, "s1"))
  assert.equal(
    entries.find((entry) => entry.reason === "journal-guard"),
    undefined,
  )
})

/**
 * Hooks-level integration: boots a hooks-core context over an isolated env
 * and a temp metrics dir, so neither config resolution nor journaling
 * touches the real home.
 * @param config Injected config overrides (applied last by loadConfig).
 * @returns The context plus the temp metrics dir (for journal assertions).
 */
function coreWith(config: Record<string, unknown>): { ctx: TurnstileContext; metricsDir: string } {
  const metricsDir = tmpDir()
  const ctx = createHooksCore({
    env: isolatedEnv(metricsDir),
    config: { home: metricsDir, alwaysEnforce: true, ...config },
  })
  return { ctx, metricsDir }
}

test("a registered pipeline child's bash write into the metrics dir is blocked at the hook", () => {
  const { ctx, metricsDir } = coreWith({})
  ctx.ledger.childToParent.set("c1", "p1")
  const journal = path.join(metricsDir, JOURNAL)
  assert.throws(
    () =>
      ctx.handleBashDispatch(
        {
          tool: "bash",
          sessionID: "c1",
          agent: "executor",
          input: { command: `echo forged >> ${journal}` },
        } as any,
        "bash",
      ),
    (e: unknown) => e instanceof BlockError,
  )
  assert.ok(
    journalEntries(metricsDir).some((e) => e.reason === "journal-guard"),
    "the child's block row journals",
  )
})

test("cp, dd, truncate, and sed -i destinations inside the metrics dir are blocked", () => {
  const { policy, entries, metricsDir } = makePolicy()
  const journal = path.join(metricsDir, JOURNAL)
  blocks(() => policy.guardJournalBashWrite("bash", `cp forged.jsonl ${journal}`, "s1"))
  blocks(() => policy.guardJournalBashWrite("bash", `dd if=f of=${journal}`, "s1"))
  blocks(() => policy.guardJournalBashWrite("bash", `truncate -s 0 ${journal}`, "s1"))
  blocks(() => policy.guardJournalBashWrite("bash", `sed -i 's/a/b/' ${journal}`, "s1"))
  blocks(() => policy.guardJournalBashWrite("bash", `mv x ${journal}`, "s1"))
  blocks(() => policy.guardJournalBashWrite("bash", `touch ${journal}`, "s1"))
  assert.equal(entries.filter((entry) => entry.reason === "journal-guard").length, 6)
})

test("sh -c, bash -c, and eval wrapper payloads targeting the journal are blocked", () => {
  const { policy, entries, metricsDir } = makePolicy()
  const journal = path.join(metricsDir, JOURNAL)
  blocks(() => policy.guardJournalBashWrite("bash", `sh -c "echo x > ${journal}"`, "s1"))
  blocks(() => policy.guardJournalBashWrite("bash", `bash -c 'cp f ${journal}'`, "s1"))
  blocks(() => policy.guardJournalBashWrite("bash", `eval "echo x > ${journal}"`, "s1"))
  blocks(() => policy.guardJournalBashWrite("bash", `env sh -c "echo x > ${journal}"`, "s1"))
  blocks(() =>
    policy.guardJournalBashWrite("bash", `sh -c "sh -c \\"sh -c 'echo x > ${journal}'\\""`, "s1"),
  )
  assert.equal(entries.filter((entry) => entry.reason === "journal-guard").length, 5)
})

test("wrapper payloads nested four deep are still collected", () => {
  const { policy, entries, metricsDir } = makePolicy()
  const journal = path.join(metricsDir, JOURNAL)
  const nested = `sh -c "sh -c 'sh -c \\"sh -c 'echo x > ${journal}'\\"'"`
  blocks(() => policy.guardJournalBashWrite("bash", nested, "s1"))
  assert.ok(entries.some((entry) => entry.reason === "journal-guard"))
})

test("a command substitution target is not resolved (documented limit)", () => {
  const { policy, entries, metricsDir } = makePolicy()
  const journal = path.join(metricsDir, JOURNAL)
  allow(() => policy.guardJournalBashWrite("bash", `echo x > $(dirname ${journal})/f`, "s1"))
  allow(() => policy.guardJournalBashWrite("bash", "echo x > `dirname /x`/f", "s1"))
  assert.equal(
    entries.find((entry) => entry.reason === "journal-guard"),
    undefined,
  )
})

test("flags between env and the wrapper head hide the payload (documented limit)", () => {
  const { policy, entries, metricsDir } = makePolicy()
  const journal = path.join(metricsDir, JOURNAL)
  allow(() => policy.guardJournalBashWrite("bash", `env -i sh -c "echo x > ${journal}"`, "s1"))
  assert.equal(
    entries.find((entry) => entry.reason === "journal-guard"),
    undefined,
  )
})

test("rm and unlink of the journal are not collected (documented limit)", () => {
  const { policy, entries, metricsDir } = makePolicy()
  const journal = path.join(metricsDir, JOURNAL)
  allow(() => policy.guardJournalBashWrite("bash", `rm -f ${journal}`, "s1"))
  allow(() => policy.guardJournalBashWrite("bash", `unlink ${journal}`, "s1"))
  assert.equal(
    entries.find((entry) => entry.reason === "journal-guard"),
    undefined,
  )
})

test("install, rsync, and ln destinations inside the metrics dir are blocked", () => {
  const { policy, entries, metricsDir } = makePolicy()
  const journal = path.join(metricsDir, JOURNAL)
  blocks(() => policy.guardJournalBashWrite("bash", `install -m 644 f ${journal}`, "s1"))
  blocks(() => policy.guardJournalBashWrite("bash", `rsync -a f ${journal}`, "s1"))
  blocks(() => policy.guardJournalBashWrite("bash", `ln -sf f ${journal}`, "s1"))
  assert.equal(entries.filter((entry) => entry.reason === "journal-guard").length, 3)
})

test("cp -t and --target= destination-first forms are blocked", () => {
  const { policy, entries, metricsDir } = makePolicy()
  blocks(() =>
    policy.guardJournalBashWrite(
      "bash",
      `cp -t ${path.join(metricsDir, "opencode", "sessions")} f`,
      "s1",
    ),
  )
  blocks(() =>
    policy.guardJournalBashWrite(
      "bash",
      `mv --target=${path.join(metricsDir, "opencode")} f`,
      "s1",
    ),
  )
  assert.equal(entries.filter((entry) => entry.reason === "journal-guard").length, 2)
})

test("a path inside a process substitution still matches as an operand (conservative over-match)", () => {
  const { policy, entries, metricsDir } = makePolicy()
  const journal = path.join(metricsDir, JOURNAL)
  // The substitution's contents are not parsed as commands, but a path
  // fragment following one still lands in the operand list and matches.
  blocks(() => policy.guardJournalBashWrite("bash", `cp f >(tee ${journal})`, "s1"))
  assert.ok(entries.some((entry) => entry.reason === "journal-guard"))
})

test("find -exec and xargs payloads are not collected (documented limits)", () => {
  const { policy, entries, metricsDir } = makePolicy()
  const journal = path.join(metricsDir, JOURNAL)
  allow(() =>
    policy.guardJournalBashWrite("bash", `find . -name f -exec cp {} ${journal} \\;`, "s1"),
  )
  allow(() => policy.guardJournalBashWrite("bash", `echo ${journal} | xargs tee`, "s1"))
  assert.equal(
    entries.find((entry) => entry.reason === "journal-guard"),
    undefined,
  )
})

test("a heredoc body inside a wrapper payload is never a write target", () => {
  const { policy, entries, metricsDir } = makePolicy()
  const journal = path.join(metricsDir, JOURNAL)
  allow(() =>
    policy.guardJournalBashWrite(
      "bash",
      `sh -c "cat > notes.txt <<EOF\necho x > ${journal}\nEOF"`,
      "s1",
    ),
  )
  assert.equal(
    entries.find((entry) => entry.reason === "journal-guard"),
    undefined,
  )
})

test("a relative target inside the metrics dir is not matched (documented string-matching limit)", () => {
  const { policy, entries, metricsDir } = makePolicy()
  const command = `cd ${metricsDir} && echo x > ${JOURNAL}`
  allow(() => policy.guardJournalBashWrite("bash", command, "s1"))
  assert.equal(
    entries.find((entry) => entry.reason === "journal-guard"),
    undefined,
  )
})

test("journal guard fails open when the journal sink rejects the block row", () => {
  const entries: any[] = []
  const metricsDir = tmpDir()
  const journaler: Journaler = {
    bindAnchorSinks() {},
    anchor() {},
    async anchorAsync() {},
    queueAnchorRefs(): void {},
    store: stubStore(),
    harness: "opencode",
    journalPath: path.join(metricsDir, JOURNAL),
    journal(entry) {
      if (entry.reason === "journal-guard") throw new Error("sink down")
      entries.push({ ...entry })
    },
    traceEvent() {},
  }
  const policy = createToolPolicy(defaultConfig({}), journaler)
  allow(() => policy.guardJournalPath("write", path.join(metricsDir, JOURNAL), "s1"))
  const errs = entries.filter((e) => e.type === "error")
  assert.equal(errs.length, 1)
  assert.match(errs[0]!.error, /tool policy guard/)
})

test("a consistent home blocks writes to the database file and the family root", () => {
  // The config home and the journaler's home agree: the guard's deny list
  // derives from the journaler's database path (its directory is the
  // turnstile home) plus the config-derived OpenCode family root, so both
  // surfaces of the same home are protected.
  const home = tmpDir()
  const journaler = testJournaler(home)
  const cfg: TurnstileConfig = { ...defaultConfig({}), home }
  const policy = createToolPolicy(cfg, journaler)
  blocks(() => policy.guardJournalPath("write", path.join(home, "turnstile.db"), "s1"))
  blocks(() =>
    policy.guardJournalPath("write", path.join(home, "opencode", "turnstile.jsonl"), "s1"),
  )
  blocks(() =>
    policy.guardJournalPath("write", path.join(home, "opencode", "sessions", "p1.jsonl"), "s1"),
  )
})
