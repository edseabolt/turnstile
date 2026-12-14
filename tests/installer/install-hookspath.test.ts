/**
 * @fileoverview Integration tests for the installer's `core.hooksPath`
 * probe (checkHooksPath in scripts/install.mjs), which runs only when the
 * repo's own default manifest is checked (the `npm run ci:installed` path).
 * The probe's git config read is driven deterministically through the
 * `GIT_CONFIG_COUNT` command-line config channel, which outranks the local
 * config, so both branches are exercised regardless of whether the working
 * clone itself has activated the shipped hook family. A file-reading pin
 * keeps the exact unset finding text and the `hooks` npm script name from
 * drifting apart.
 */

import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { spawnSync } from "node:child_process"
import type { SpawnSyncReturns } from "node:child_process"
import { join } from "node:path"
import type { TestContext } from "node:test"

import { freshScratch, repoRoot } from "../support/install-harness.ts"

/** The hooksPath value the shipped hook family expects. */
const EXPECTED = "scripts/git-hooks"

/** The exact unset finding text the check prints on stderr. */
const UNSET_FINDING = "check: hooksPath not set to scripts/git-hooks (run: npm run hooks)"

/**
 * Spawns scripts/install.mjs with the given args under a temp HOME, with
 * `core.hooksPath` injected through git's command-line config channel (the
 * highest-precedence config source, above the clone's local config).
 * @param {string[]} args CLI args for the installer.
 * @param {string} home The temp HOME to pin in the child env.
 * @param {string} hooksPath The `core.hooksPath` value the child's git sees.
 * @returns {SpawnSyncReturns<string>} The spawn result with utf8 stdout/stderr.
 */
function spawnWithHooksPath(
  args: string[],
  home: string,
  hooksPath: string,
): SpawnSyncReturns<string> {
  return spawnSync(process.execPath, [join(repoRoot, "scripts/install.mjs"), ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      HOME: home,
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "core.hooksPath",
      GIT_CONFIG_VALUE_0: hooksPath,
    },
  })
}

/**
 * Installs the repo's own default manifest under a temp HOME so a later
 * `--check` isolates the hooksPath signal (a fresh HOME otherwise fails the
 * check on missing install entries before the probe even runs).
 * @param {TestContext} t The node:test context of the calling test.
 * @returns {string} The temp HOME the install wrote into.
 */
function installedHome(t: TestContext): string {
  const home = freshScratch(t)
  const install = spawnWithHooksPath([], home, EXPECTED)
  assert.equal(install.status, 0, install.stderr)
  return home
}

/** A divergent hooksPath names the observed value and fails the check. */
test("check hooksPath: a divergent value is reported with the observed value and exits 1", (t) => {
  const home = freshScratch(t)
  const res = spawnWithHooksPath(["--check"], home, ".githooks")
  assert.equal(res.status, 1)
  assert.match(
    res.stderr,
    /check: hooksPath is "\.githooks", not scripts\/git-hooks \(run: npm run hooks to replace it; this disables any hooks framework configured there\)/,
  )
})

/** An empty hooksPath value collapses to the unset finding and fails the check. */
test("check hooksPath: no configured value reports the unset finding and exits 1", (t) => {
  const home = freshScratch(t)
  const res = spawnWithHooksPath(["--check"], home, "")
  assert.equal(res.status, 1)
  assert.ok(res.stderr.includes(UNSET_FINDING), res.stderr)
})

/** The expected hooksPath passes the probe and the whole check exits 0. */
test("check hooksPath: the shipped hooksPath passes and exits 0", (t) => {
  const home = installedHome(t)
  const res = spawnWithHooksPath(["--check"], home, EXPECTED)
  assert.equal(res.status, 0, res.stderr)
  assert.ok(res.stdout.includes("check: hooksPath scripts/git-hooks"), res.stdout)
})

/** The unset finding text and the `hooks` script name cannot drift apart. */
test("the unset finding text and the npm run hooks script are pinned", () => {
  const installer = readFileSync(join(repoRoot, "scripts", "install.mjs"), "utf8")
  assert.ok(
    installer.includes(`console.error("${UNSET_FINDING}")`),
    "install.mjs must print the exact unset finding the tests and docs reference",
  )
  const pkg = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")) as {
    scripts: Record<string, string>
  }
  assert.equal(
    pkg.scripts.hooks,
    "git config core.hooksPath scripts/git-hooks",
    "the fix command the finding names must stay the npm script's exact behavior",
  )
})
