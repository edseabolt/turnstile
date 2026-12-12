/**
 * @fileoverview CI/CD protected-class tests: the guard boundary
 * (`guardCicdPath` / `guardCicdBashWrite` over `createToolPolicy` with an
 * injected capturing journaler) covering the master switch, the default
 * class, the `cicdAllow` exemption, the wholesale `cicdPaths` replacement,
 * `cicdExtraPaths`, the bash redirect/`tee` arm, `pathDeny` precedence, and
 * fail-open — plus the hooks-level pipeline-child exemption and the
 * dormant-session (not armed) enforcement.
 */

import { test } from "node:test"
import assert from "node:assert/strict"
import * as path from "node:path"

import { BlockError } from "../../src/gates/gates.ts"
import { defaultConfig } from "../../src/config/config.ts"
import { mergeToolPolicyPatch } from "../../src/config/config-merge.ts"
import { createToolPolicy, type ToolPolicy } from "../../src/tool-policy/tool-policy.ts"
import {
  classifyBashWrite,
  collectBashWriteTargets,
  splitBashWriteSimples,
} from "../../src/tool-policy/bash-write.ts"
import type { Journaler } from "../../src/journal/journal.ts"
import type { TurnstileConfig, TurnstileToolPolicy } from "../../src/util/types.ts"
import { createHooksCore, type TurnstileContext } from "../../src/hooks/hooks-core.ts"
import { isolatedEnv, journalEntries, stubStore, tmpDir } from "../support/helpers.ts"

/**
 * Builds a capturing Journaler: every journal entry is deep-copied into
 * `entries`, every trace line is appended to `traces`.
 * @returns The journaler plus the captured entries and traces.
 */
function captureJournaler(): { journaler: Journaler; entries: any[]; traces: string[] } {
  const entries: any[] = []
  const traces: string[] = []
  const journaler: Journaler = {
    bindAnchorSinks() {},
    anchor() {},
    async anchorAsync() {},
    queueAnchorRefs(): void {},
    store: stubStore(),
    harness: "opencode",
    journalPath: "",
    journal(entry) {
      entries.push({ ...entry })
    },
    traceEvent(agent, event, detail, sessionID) {
      traces.push(`${agent} | ${event} | ${detail}${sessionID ? ` | ${sessionID}` : ""}`)
    },
  }
  return { journaler, entries, traces }
}

/**
 * Builds a policy over the full default config with optional `toolPolicy`
 * overrides (merged one level deep, mirroring `mergeConfig`) and a capturing
 * journaler.
 * @param overrides The `toolPolicy` overrides.
 * @returns The policy, its journaled entries, and its trace lines.
 */
function makePolicy(overrides: Partial<TurnstileToolPolicy> = {}): {
  policy: ToolPolicy
  entries: any[]
  traces: string[]
} {
  const { journaler, entries, traces } = captureJournaler()
  const cfg: TurnstileConfig = {
    ...defaultConfig({}),
    toolPolicy: { ...defaultConfig({}).toolPolicy, ...overrides },
  }
  return { policy: createToolPolicy(cfg, journaler), entries, traces }
}

/** Asserts the next call does not throw (allow path). */
function allow(fn: () => void): void {
  assert.doesNotThrow(fn)
}

/** Asserts the next call throws the deliberate `BlockError`. */
function blocks(fn: () => void): void {
  assert.throws(fn, (e: unknown) => e instanceof BlockError)
}

/** The single `cicd-guard` block entry, or null when none was journaled. */
function cicdBlock(entries: any[]): any | null {
  return entries.find((e) => e.reason === "cicd-guard") ?? null
}

/** The default class blocks a protected write and journals `cicd-guard`;
 *  an unprotected path and a bare relative path without the marker pass. */
test("default class blocks a protected write and allows unprotected paths", () => {
  const { policy, entries, traces } = makePolicy()
  blocks(() => policy.guardCicdPath("write", ".github/workflows/ci.yml", "s1"))
  allow(() => policy.guardCicdPath("edit", "src/index.ts", "s1"))
  allow(() => policy.guardCicdPath("write", "docs/plan.md", "s1"))
  const blocked = cicdBlock(entries)
  assert.ok(blocked)
  assert.equal(blocked.type, "blocked")
  assert.equal(blocked.tool, "write")
  assert.equal(blocked.rule, 0)
  assert.equal(blocked.sessionID, "s1")
  assert.ok(traces.some((t) => t.startsWith("tool-policy | blocked | write cicd-guard | s1")))
})

/** Every built-in class pattern blocks its shape (one representative each). */
test("each built-in CI/CD pattern blocks a matching write", () => {
  const { policy } = makePolicy()
  for (const path of [
    ".github/workflows/ci.yml",
    "repo/.github/CODEOWNERS",
    ".gitlab-ci.yml",
    ".circleci/config.yml",
    ".drone.yml",
    "Jenkinsfile",
    "azure-pipelines.yml",
    ".travis.yml",
  ]) {
    blocks(() => policy.guardCicdPath("write", path, "s1"))
  }
})

/** `cicdGuard: false` disables the class entirely (write and bash arms). */
test("cicdGuard false disables the class on both arms", () => {
  const { policy, entries } = makePolicy({ cicdGuard: false })
  allow(() => policy.guardCicdPath("write", ".github/workflows/ci.yml", "s1"))
  allow(() => policy.guardCicdBashWrite("bash", "echo x > .github/workflows/ci.yml", "gate", "s1"))
  assert.equal(cicdBlock(entries), null)
})

/** An empty compiled class is a no-op on both arms even with the guard on. */
test("an empty cicdPaths list never blocks", () => {
  const { policy, entries } = makePolicy({ cicdPaths: [] })
  allow(() => policy.guardCicdPath("write", ".github/workflows/ci.yml", "s1"))
  allow(() => policy.guardCicdBashWrite("bash", "echo x > .github/workflows/ci.yml", "gate", "s1"))
  assert.equal(cicdBlock(entries), null)
})

/** An absent/non-string path is a silent no-op (normal for the class check:
 *  no misconfiguration journal), and an empty/absent command is a bash-arm
 *  no-op. */
test("absent paths and empty commands are silent no-ops", () => {
  const { policy, entries } = makePolicy()
  allow(() => policy.guardCicdPath("write", undefined, "s1"))
  allow(() => policy.guardCicdPath("edit", "", "s1"))
  allow(() => policy.guardCicdBashWrite("bash", "", "gate", "s1"))
  allow(() => policy.guardCicdBashWrite("bash", null, "gate", "s1"))
  assert.deepEqual(entries, [])
})

/** A `cicdAllow` match allows even a protected path; without a match the
 *  class still blocks. */
test("cicdAllow exempts a matching protected path", () => {
  const { policy, entries } = makePolicy({ cicdAllow: ["git/turnstile/\\.github/"] })
  allow(() =>
    policy.guardCicdPath("write", "/Users/me/git/turnstile/.github/workflows/ci.yml", "s1"),
  )
  blocks(() => policy.guardCicdPath("write", "/Users/me/other/.github/workflows/ci.yml", "s1"))
  assert.ok(cicdBlock(entries))
})

/** A configured `cicdPaths` replaces the default wholesale: an old default
 *  pattern no longer blocks and the new entry does. */
test("cicdPaths replaces the default class wholesale", () => {
  const { policy } = makePolicy({ cicdPaths: ["deploy\\.yml$"] })
  allow(() => policy.guardCicdPath("write", ".github/workflows/ci.yml", "s1"))
  blocks(() => policy.guardCicdPath("write", "deploy.yml", "s1"))
})

/** `cicdExtraPaths` appends to the effective class: `Dockerfile` blocks only
 *  when configured. */
test("cicdExtraPaths appends opt-in deployment manifests", () => {
  const off = makePolicy()
  allow(() => off.policy.guardCicdPath("write", "Dockerfile", "s1"))
  const on = makePolicy({ cicdExtraPaths: ["Dockerfile$"] })
  blocks(() => on.policy.guardCicdPath("write", "Dockerfile", "s1"))
  // The built-in class still applies alongside the extras.
  blocks(() => on.policy.guardCicdPath("write", ".gitlab-ci.yml", "s1"))
})

/** An invalid `cicdPaths` element is dropped with a warning at merge time. */
test("an invalid cicdPaths element is dropped with a merge warning", () => {
  const cfg = defaultConfig({})
  const warnings: string[] = []
  mergeToolPolicyPatch(cfg, { cicdPaths: ["\\.github/workflows/", "("] }, warnings)
  assert.ok(warnings.some((w) => w.includes("cicdPaths[1]")))
  assert.deepEqual(cfg.toolPolicy.cicdPaths, ["\\.github/workflows/"])
})

/** A non-array `cicdPaths` keeps the default (fail-safe), mirroring the
 *  denylist merge. */
test("a non-array cicdPaths keeps the default", () => {
  const cfg = defaultConfig({})
  const warnings: string[] = []
  mergeToolPolicyPatch(cfg, { cicdPaths: "nope" }, warnings)
  assert.deepEqual(cfg.toolPolicy.cicdPaths, defaultConfig({}).toolPolicy.cicdPaths)
  assert.ok(warnings.some((w) => w.includes("must be an array")))
})

/** The bash arm blocks a redirect target in the class, never a read, a
 *  `/dev` target, or a non-gate verdict. */
test("cicd bash arm matches redirect targets, never reads", () => {
  const { policy, entries } = makePolicy()
  blocks(() => policy.guardCicdBashWrite("bash", "echo x > .github/workflows/ci.yml", "gate", "s1"))
  allow(() => policy.guardCicdBashWrite("bash", "cat .github/workflows/ci.yml", "none", "s1"))
  allow(() => policy.guardCicdBashWrite("bash", "echo x > /dev/null", "none", "s1"))
  allow(() => policy.guardCicdBashWrite("bash", "npm test > log", "telemetry", "s1"))
  const blocked = cicdBlock(entries)
  assert.ok(blocked)
  assert.equal(blocked.tool, "bash")
})

/** The bash arm catches a `tee` file operand in the class, including with a
 *  flag, and honors `cicdAllow` per target. */
test("cicd bash arm catches tee file operands and honors cicdAllow", () => {
  const { policy } = makePolicy()
  blocks(() => policy.guardCicdBashWrite("bash", "echo x | tee .gitlab-ci.yml", "gate", "s1"))
  blocks(() => policy.guardCicdBashWrite("bash", "tee -a .travis.yml", "gate", "s1"))
  const exempt = makePolicy({ cicdAllow: ["\\.gitlab-ci\\.yml$"] })
  allow(() => exempt.policy.guardCicdBashWrite("bash", "echo x | tee .gitlab-ci.yml", "gate", "s1"))
})

/** A heredoc body line's redirect is never a target: the full command runs
 *  through the real classifier (verdict `telemetry`) and the bash arm skips
 *  the heredoc-capped simples, so the body line's protected path never
 *  blocks. */
test("heredoc body lines never trip the cicd bash arm", () => {
  const { policy, entries } = makePolicy()
  const cmd = "cat > gen.sh <<EOF\necho x > .github/workflows/ci.yml\nEOF"
  assert.equal(classifyBashWrite(cmd), "telemetry")
  allow(() => policy.guardCicdBashWrite("bash", cmd, classifyBashWrite(cmd), "s1"))
  assert.equal(cicdBlock(entries), null)
})

/** The block row and error name the source list the matching rule came from
 *  (`cicdPaths` vs `cicdExtraPaths`), so `rule:<index>` is unambiguous. */
test("the cicd block names its source list in the journal row and error", () => {
  const { policy, entries } = makePolicy({ cicdExtraPaths: ["Dockerfile$"] })
  assert.throws(
    () => policy.guardCicdPath("write", "Dockerfile", "s1"),
    /BLOCKED by turnstile:.*toolPolicy\.cicdExtraPaths/,
  )
  const blocked = cicdBlock(entries)
  assert.ok(blocked)
  assert.equal(blocked.list, "cicdExtraPaths")
  assert.equal(blocked.rule, 0)
})

/** `collectBashWriteTargets` collects redirect targets and tee file operands,
 *  and nothing for a non-tee head without redirects. */
test("collectBashWriteTargets collects redirects and tee operands", () => {
  assert.deepEqual(collectBashWriteTargets("echo x > a.yml >> b.yml"), ["a.yml", "b.yml"])
  assert.deepEqual(collectBashWriteTargets("tee -a f.yml"), ["f.yml"])
  assert.deepEqual(collectBashWriteTargets("cat file.txt"), [])
})

/** The splitter marks only heredoc body lines as body simples: the
 *  operator-carrying simple keeps `body: false` (its targets stay
 *  collectable) while the cap flag is already on for it, and the body lines
 *  after it are skipped by the CI/CD collector. */
test("splitBashWriteSimples marks body lines, not the heredoc operator simple", () => {
  const simples = splitBashWriteSimples("cat > .github/workflows/ci.yml <<EOF\nname: ci\nEOF")
  assert.equal(simples.length, 3)
  assert.equal(simples[0]!.heredoc, true)
  assert.equal(simples[0]!.body, false)
  assert.equal(simples[1]!.heredoc, true)
  assert.equal(simples[1]!.body, true)
  assert.equal(simples[2]!.body, true)
  assert.deepEqual(collectBashWriteTargets(simples[0]!.simple), [".github/workflows/ci.yml"])
  assert.deepEqual(collectBashWriteTargets(simples[1]!.simple), [])
})

/** `pathDeny` outranks `cicdAllow`: a path matching both is still blocked by
 *  the denylist guard (deny wins, journal reasons disjoint). */
test("pathDeny still blocks a path cicdAllow exempts", () => {
  const { policy, entries } = makePolicy({
    pathDeny: ["\\.env$"],
    cicdAllow: ["\\.env$"],
  })
  blocks(() => policy.guardPath("write", "/repo/.env", "s1"))
  const blocked = entries.find((e) => e.reason === "tool-policy")
  assert.ok(blocked)
  assert.equal(cicdBlock(entries), null)
})

/** An internal failure inside the guard journals `{type:"error"}` and allows
 *  (fail-open), mirroring the shared guardFailOpen contract. */
test("cicd guard fails open when the journal sink rejects the block row", () => {
  const entries: any[] = []
  const journaler: Journaler = {
    bindAnchorSinks() {},
    anchor() {},
    async anchorAsync() {},
    queueAnchorRefs(): void {},
    store: stubStore(),
    harness: "opencode",
    journalPath: "",
    journal(entry) {
      if (entry.reason === "cicd-guard") throw new Error("sink down")
      entries.push({ ...entry })
    },
    traceEvent() {},
  }
  const policy = createToolPolicy(defaultConfig({}), journaler)
  allow(() => policy.guardCicdPath("write", ".github/workflows/ci.yml", "s1"))
  const errs = entries.filter((e) => e.type === "error")
  assert.equal(errs.length, 1)
  assert.match(errs[0]!.error, /tool policy guard/)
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

/** Registers the pipeline-child edge for session `c1` under parent `p1`. */
function registerChild(ctx: TurnstileContext): void {
  ctx.ledger.childToParent.set("c1", "p1")
}

/** The repo root: a stable, non-temp project directory, so absolute targets
 *  built from it never classify as scratch regardless of the ambient cwd
 *  (the suite's shared process may be left chdir'd into a temp project by
 *  another file).
 *  @returns The repo root absolute path. */
function repoRoot(): string {
  return path.resolve(import.meta.dirname, "..", "..")
}

/** A pipeline child's write to a protected path is exempt (its writes are
 *  the approved plan's work); the parent's identical write is blocked. */
test("pipeline child write to a protected path is exempt; parent is blocked", () => {
  const { ctx, metricsDir } = coreWith({})
  registerChild(ctx)
  const childEvent = {
    tool: "write",
    sessionID: "c1",
    agent: "executor",
    input: { filePath: path.join(repoRoot(), ".github/workflows/ci.yml") },
  }
  ctx.handleWriteEditDispatch(childEvent as any, "write")
  assert.equal(journalEntries(metricsDir).filter((e) => e.reason === "cicd-guard").length, 0)
  assert.throws(
    () =>
      ctx.handleWriteEditDispatch(
        {
          tool: "write",
          sessionID: "p1",
          input: { filePath: path.join(repoRoot(), ".github/workflows/ci.yml") },
        } as any,
        "write",
      ),
    /BLOCKED by turnstile:.*cicdPaths/,
  )
  assert.ok(journalEntries(metricsDir).some((e) => e.reason === "cicd-guard"))
})

/** Dormant session (not armed): a parent write to a protected path is still
 *  blocked — the class enforces regardless of arming, like the denylists. */
test("dormant session still blocks a parent write to a protected path", () => {
  const { ctx, metricsDir } = coreWith({ alwaysEnforce: false })
  assert.throws(
    () =>
      ctx.handleWriteEditDispatch(
        {
          tool: "edit",
          sessionID: "p1",
          input: { filePath: path.join(repoRoot(), ".gitlab-ci.yml") },
        } as any,
        "edit",
      ),
    (e: unknown) => e instanceof BlockError,
  )
  assert.ok(journalEntries(metricsDir).some((e) => e.reason === "cicd-guard"))
})

/** Real bash commands through the hook (no hand-fed verdicts): a redirect
 *  into a protected path blocks, a heredoc redirect into one blocks too (the
 *  operator-carrying simple is a real file write), and the heredoc command
 *  whose body line redirects into one does not — the classifier caps it at
 *  telemetry and the bash arm skips only the body simples. */
test("hook-level bash dispatch: redirect blocked, heredoc body allowed", () => {
  const { ctx, metricsDir } = coreWith({})
  assert.throws(
    () =>
      ctx.handleBashDispatch(
        {
          tool: "bash",
          sessionID: "p1",
          input: { command: "echo x > .github/workflows/ci.yml" },
        } as any,
        "bash",
      ),
    /BLOCKED by turnstile:.*cicdPaths/,
  )
  assert.ok(journalEntries(metricsDir).some((e) => e.reason === "cicd-guard"))
  assert.throws(
    () =>
      ctx.handleBashDispatch(
        {
          tool: "bash",
          sessionID: "p1",
          input: { command: "cat > .github/workflows/ci.yml <<EOF\nname: ci\nEOF" },
        } as any,
        "bash",
      ),
    /BLOCKED by turnstile:.*cicdPaths/,
  )
  const heredoc = "cat > gen.sh <<EOF\necho x > .github/workflows/ci.yml\nEOF"
  ctx.handleBashDispatch(
    { tool: "bash", sessionID: "p1", input: { command: heredoc } } as any,
    "bash",
  )
  const blocks = journalEntries(metricsDir).filter((e) => e.reason === "cicd-guard")
  assert.equal(blocks.length, 2)
  assert.equal(blocks[0]!.list, "cicdPaths")
  assert.equal(blocks[1]!.list, "cicdPaths")
})
