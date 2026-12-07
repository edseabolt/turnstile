/**
 * @fileoverview DRY-pair test for the standalone scripts' copied default
 * metrics-home rule: each script carries a one-line copy of
 * `defaultMetricsDir` from `src/journal/journal.ts` (the canonical source),
 * and this test pins the copies to the canonical value, so a default change
 * in the TS source cannot silently desync the read surfaces.
 */

import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, test } from "node:test"
import { defaultMetricsDir as tsDefaultMetricsDir } from "../../src/journal/journal.ts"
import { legacyDefaultMetricsDir as tsLegacyDefaultMetricsDir } from "../../src/journal/journal.ts"

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..")

/** The sandboxed environment the canonical value is computed against. */
const SANDBOX_ENV: Record<string, string | undefined> = {
  HOME: "/home/sandboxed",
  XDG_DATA_HOME: "/data/sandboxed",
}

/** Reads a script's source text. */
function readSource(name: string): string {
  return readFileSync(join(repoRoot, "scripts", name), "utf8")
}

describe("script default-metrics-home copies", () => {
  test("the canonical default resolves to `<XDG base>/turnstile`", () => {
    assert.equal(tsDefaultMetricsDir(SANDBOX_ENV), "/data/sandboxed/turnstile")
  })

  test("the canonical legacy default resolves to `<XDG base>/opencode/metrics`", () => {
    assert.equal(tsLegacyDefaultMetricsDir(SANDBOX_ENV), "/data/sandboxed/opencode/metrics")
  })

  for (const script of ["journal-read.mjs", "evidence.mjs", "status.mjs"]) {
    test(`${script}'s copy joins \`<base>/turnstile\` like the canonical source`, () => {
      const source = readSource(script)
      assert.match(
        source,
        /return path\.join\(base, "turnstile"\)/,
        `${script}'s default-metrics-home copy must join \`<base>/turnstile\``,
      )
      // journal-read.mjs also carries the legacy-default copy (a deliberate
      // read fallback), so only the default function's own body is pinned.
      const fn = source.match(/function defaultMetricsDir\([\s\S]*?\n\}/)?.[0]
      assert.ok(fn, `${script} must define defaultMetricsDir`)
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
