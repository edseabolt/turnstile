/**
 * @fileoverview DRY-pair test for the standalone scripts' copied default
 * turnstile-home rule: each script carries a one-line copy of
 * `defaultTurnstileHome` from `src/journal/journal.ts` (the canonical
 * source), and this test pins the copies to the canonical value, so a
 * default change in the TS source cannot silently desync the read surfaces.
 * The home resolution chain itself (TURNSTILE_HOME → config home →
 * deprecated TURNSTILE_METRICS_DIR → legacy config metricsDir →
 * `~/.turnstile`) is pinned against journal-read.mjs's `resolveConfig`, the
 * canonical copy, along with the pre-upgrade XDG-default tree walk.
 */

import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import * as fs from "node:fs"
import * as os from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, test } from "node:test"
import { defaultTurnstileHome as tsDefaultTurnstileHome } from "../../src/journal/journal.ts"
import {
  defaultMetricsDir as tsDefaultMetricsDir,
  legacyDefaultMetricsDir as tsLegacyDefaultMetricsDir,
} from "../../src/journal/journal.ts"

/** The script-side surface this test pins (plain JS, imported dynamically). */
interface JournalRead {
  isExplicitHome(env: Record<string, string | undefined>): boolean
  listSinkFamilies(home: string, env: Record<string, string | undefined>): string[]
  oldDefaultMetricsDir(env: Record<string, string | undefined>): string
  resolveConfig(
    env: Record<string, string | undefined>,
    tailFlag: number | null,
  ): Promise<{ metricsDir: string }>
}
const journalReadPath = new URL("../../scripts/journal-read.mjs", import.meta.url).href
const journalReadModule: unknown = await import(journalReadPath)
const journalRead = journalReadModule as JournalRead

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..")

/** The sandboxed environment the canonical value is computed against. */
const SANDBOX_ENV: Record<string, string | undefined> = {
  HOME: "/home/sandboxed",
  XDG_DATA_HOME: "/data/sandboxed",
}
/** A sandbox dir for the script-chain fixtures. */
const sandboxDir = fs.mkdtempSync(join(os.tmpdir(), "turnstile-script-chain-"))
/** A config path that never exists: isolates the script chain's file layer. */
const noUserConfig = join(sandboxDir, "no-user-layer.json")

/** Reads a script's source text. */
function readSource(name: string): string {
  return readFileSync(join(repoRoot, "scripts", name), "utf8")
}

describe("script default-turnstile-home copies", () => {
  test("the canonical default resolves to `<HOME>/.turnstile` (XDG ignored)", () => {
    assert.equal(tsDefaultTurnstileHome(SANDBOX_ENV), "/home/sandboxed/.turnstile")
  })

  test("the canonical default metrics home resolves to `<XDG base>/turnstile`", () => {
    assert.equal(tsDefaultMetricsDir(SANDBOX_ENV), "/data/sandboxed/turnstile")
  })

  test("the canonical legacy default resolves to `<XDG base>/opencode/metrics`", () => {
    assert.equal(tsLegacyDefaultMetricsDir(SANDBOX_ENV), "/data/sandboxed/opencode/metrics")
  })
  test("the canonical default ignores a relative HOME and falls back to the OS home", () => {
    const dir = tsDefaultTurnstileHome({ TURNSTILE_HOME: undefined, HOME: "relative/home" })
    assert.ok(dir.endsWith(".turnstile"))
  })
  test("the canonical legacy resolvers ignore a relative XDG base and fall back to HOME", () => {
    const env = { HOME: "/home/sandboxed", XDG_DATA_HOME: "relative/xdg" }
    assert.equal(tsLegacyDefaultMetricsDir(env), "/home/sandboxed/.local/share/opencode/metrics")
  })
  test("the canonical legacy resolvers fall back to the OS home without HOME", () => {
    const dir = tsLegacyDefaultMetricsDir({ XDG_DATA_HOME: undefined, HOME: "relative/home" })
    assert.ok(dir.endsWith("opencode/metrics"))
  })
  test("the script home chain prefers TURNSTILE_HOME over the deprecated alias", async () => {
    const env = {
      TURNSTILE_CONFIG: noUserConfig,
      TURNSTILE_HOME: "/home/first",
      TURNSTILE_METRICS_DIR: "/home/second",
    }
    assert.equal((await journalRead.resolveConfig(env, null)).metricsDir, "/home/first/opencode")
  })
  test("the script home chain falls through to the deprecated alias", async () => {
    const env = { TURNSTILE_CONFIG: noUserConfig, TURNSTILE_METRICS_DIR: "/home/legacy" }
    assert.equal((await journalRead.resolveConfig(env, null)).metricsDir, "/home/legacy/opencode")
  })
  test("the script home chain honors a config home key", async () => {
    const cfg = join(sandboxDir, "home-key.json")
    fs.writeFileSync(cfg, JSON.stringify({ home: "/home/from-config" }))
    const env = { TURNSTILE_CONFIG: cfg }
    assert.equal(
      (await journalRead.resolveConfig(env, null)).metricsDir,
      "/home/from-config/opencode",
    )
  })
  test("the script home chain falls back to ~/.turnstile without XDG", async () => {
    const env = {
      TURNSTILE_CONFIG: noUserConfig,
      HOME: "/home/sandboxed",
      XDG_DATA_HOME: undefined,
    }
    assert.equal(
      (await journalRead.resolveConfig(env, null)).metricsDir,
      "/home/sandboxed/.turnstile/opencode",
    )
  })
  test("the script walk covers the pre-upgrade XDG default tree", async () => {
    const env = {
      TURNSTILE_CONFIG: noUserConfig,
      HOME: "/home/sandboxed",
      XDG_DATA_HOME: "/data/old-default",
    }
    const families = journalRead.listSinkFamilies("/home/current", env)
    assert.ok(families.includes("/data/old-default/turnstile/opencode/sessions"))
    assert.ok(families.includes("/data/old-default/turnstile/claude-code/sessions"))
    assert.equal(
      journalRead.oldDefaultMetricsDir(env),
      "/data/old-default/turnstile",
      "the pre-upgrade default tree resolves at $XDG_DATA_HOME/turnstile",
    )
  })
  test("isExplicitHome treats TURNSTILE_HOME, the alias, and config home as explicit", async () => {
    assert.ok(journalRead.isExplicitHome({ TURNSTILE_HOME: "/any" }))
    assert.ok(journalRead.isExplicitHome({ TURNSTILE_METRICS_DIR: "/any" }))
    const cfg = join(sandboxDir, "explicit-home.json")
    fs.writeFileSync(cfg, JSON.stringify({ home: "/any" }))
    assert.ok(journalRead.isExplicitHome({ TURNSTILE_CONFIG: cfg }))
    assert.ok(!journalRead.isExplicitHome({ TURNSTILE_CONFIG: noUserConfig }))
  })

  for (const script of ["journal-read.mjs", "evidence.mjs", "status.mjs"]) {
    test(`${script}'s copy joins \`<home>/.turnstile\` like the canonical source`, () => {
      const source = readSource(script)
      assert.match(
        source,
        /return path\.join\(home, "\.turnstile"\)/,
        `${script}'s default-home copy must join \`<home>/.turnstile\``,
      )
      // journal-read.mjs also carries the legacy-default copy (a deliberate
      // read fallback), so only the default function's own body is pinned.
      const fn = source.match(/function defaultMetricsDir\([\s\S]*?\n\}/)?.[0]
      assert.ok(fn, `${script} must define defaultMetricsDir`)
      assert.doesNotMatch(fn, /XDG_DATA_HOME/, "XDG no longer influences the default")
      assert.doesNotMatch(fn, /opencode/, "the pre-rename default must not come back")
    })
  }
  test("evidence.mjs's rotation copy mirrors the canonical rotateIfLarge", () => {
    const script = readSource("evidence.mjs")
    assert.match(script, /function rotateIfLarge\(/, "the rotation copy must exist")
    assert.match(
      script,
      /5 \* 1024 \* 1024/,
      "the default rotation threshold must match the config default",
    )
  })
})

describe("badge staleness rule mirrors", () => {
  // The CI posting job and the local `--emit-if-stale` rule must agree on
  // the walk-back parameters: the same commit bound and the same
  // evidence-only prefix. A divergence costs at worst a spurious emit or a
  // spurious CI notice, never a false "fresh", but the parameters are pinned
  // here so the two copies cannot drift silently.
  const workflow = readFileSync(
    join(repoRoot, ".github", "workflows", "turnstile-evidence.yml"),
    "utf8",
  )
  const emitter = readSource("evidence.mjs")

  test("both copies bound the walk-back at 100 commits", () => {
    assert.match(workflow, /MAX_WALK = 100/, "the workflow walk bound")
    assert.match(emitter, /const MAX_WALK = 100/, "the emitter walk bound")
  })

  test("both copies use the .turnstile/ evidence-only prefix", () => {
    assert.match(workflow, /startsWith\("\.turnstile\/"\)/, "the workflow evidence prefix")
    assert.match(emitter, /EVIDENCE_PREFIX = "\.turnstile\/"/, "the emitter evidence prefix")
  })

  test("the CI evidence-only predicate keeps the < 300 file-count cap", () => {
    // GitHub caps a commit's file list at 300 entries; a full list cannot
    // prove a commit is evidence-only, so the predicate must keep rejecting
    // it (conservative: the badge reads stale rather than wrongly fresh).
    assert.match(workflow, /files\.length < 300/, "the GitHub files-list cap guard")
  })
})
