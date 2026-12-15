/**
 * @fileoverview Integration tests for the installer's `core.hooksPath`
 * handling in scripts/install.mjs: the check probe (which runs only when
 * the repo's own default manifest is checked, the `npm run ci:installed`
 * path) and the install-mode activation that `npm run init` performs
 * against a git clone. The probe's git config read is driven
 * deterministically through the `GIT_CONFIG_COUNT` command-line config
 * channel, which outranks the local config, so both check branches are
 * exercised regardless of whether the working clone itself has activated
 * the shipped hook family. The activation tests pin a scratch git
 * repository through `GIT_DIR`/`GIT_WORK_TREE` and blank global/system
 * config files, so a config write can only land in the scratch repo, never
 * in the working clone. A file-reading pin keeps the exact unset finding
 * text and the `hooks` npm script name from drifting apart.
 */

import { test } from "node:test"
import assert from "node:assert/strict"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { execFileSync, spawnSync } from "node:child_process"
import type { SpawnSyncReturns } from "node:child_process"
import { dirname, join } from "node:path"
import type { TestContext } from "node:test"

import {
  DEST,
  SRC,
  freshScratch,
  repoRoot,
  singleEntryManifest,
} from "../support/install-harness.ts"

/** The hooksPath value the shipped hook family expects. */
const EXPECTED = "scripts/git-hooks"

/** The exact unset finding text the check prints on stderr. */
const UNSET_FINDING = "check: hooksPath not set to scripts/git-hooks (run: npm run hooks)"

/** The shared caveat text both the divergent finding and the activation note carry. */
const HOOKS_CAVEAT = "this disables any hooks framework configured there"

/**
 * Builds the git-isolation env block for a scratch repository: GIT_DIR and
 * GIT_WORK_TREE pin every git call in the child to the scratch repo, and
 * blank global/system config files keep a developer's own core.hooksPath
 * out of the result. The blank global file is created on demand because a
 * missing GIT_CONFIG_GLOBAL file is fatal for git.
 * @param {string} gitDir Absolute path of the scratch repo's .git dir.
 * @returns {Record<string, string>} Env entries to merge into a child env.
 */
function gitIsolationEnv(gitDir: string): Record<string, string> {
  const dir = dirname(gitDir)
  const globalConfig = join(dir, "gitconfig-global")
  if (!existsSync(globalConfig)) writeFileSync(globalConfig, "")
  return {
    GIT_DIR: gitDir,
    GIT_WORK_TREE: dir,
    GIT_CONFIG_GLOBAL: globalConfig,
    GIT_CONFIG_SYSTEM: "/dev/null",
  }
}

/**
 * Spawns scripts/install.mjs with the given args under a temp HOME, with
 * `core.hooksPath` injected through git's command-line config channel (the
 * highest-precedence config source, above the clone's local config). Pass
 * `null` as hooksPath to spawn without the injection. When `gitDir` is
 * given, the child's git calls are pinned to that scratch repository and
 * its global/system config is blanked.
 * @param {string[]} args CLI args for the installer.
 * @param {string} home The temp HOME to pin in the child env.
 * @param {string | null} hooksPath The `core.hooksPath` value the child's git sees, or null for no injection.
 * @param {{gitDir?: string}} [options] Optional git isolation for the activation tests.
 * @returns {SpawnSyncReturns<string>} The spawn result with utf8 stdout/stderr.
 */
function spawnWithHooksPath(
  args: string[],
  home: string,
  hooksPath: string | null,
  options: { gitDir?: string } = {},
): SpawnSyncReturns<string> {
  const env: Record<string, string | undefined> = { ...process.env, HOME: home }
  if (options.gitDir) Object.assign(env, gitIsolationEnv(options.gitDir))
  if (hooksPath !== null) {
    env.GIT_CONFIG_COUNT = "1"
    env.GIT_CONFIG_KEY_0 = "core.hooksPath"
    env.GIT_CONFIG_VALUE_0 = hooksPath
  }
  return spawnSync(process.execPath, [join(repoRoot, "scripts/install.mjs"), ...args], {
    encoding: "utf8",
    env,
  })
}

/**
 * Spawns scripts/install.mjs with the given args under a temp HOME with no
 * command-line config injection, optionally pinned to a scratch git repo.
 * The activation tests use this so the installer sees the scratch repo's
 * own local `core.hooksPath`, not an injected one.
 * @param {string[]} args CLI args for the installer.
 * @param {{home: string, gitDir?: string}} options The temp HOME and optional scratch git dir.
 * @returns {SpawnSyncReturns<string>} The spawn result with utf8 stdout/stderr.
 */
function spawnDefaults(
  args: string[],
  { home, gitDir }: { home: string; gitDir?: string },
): SpawnSyncReturns<string> {
  return spawnWithHooksPath(args, home, null, { gitDir })
}

/**
 * Creates a scratch dir initialized as a git repository and registers its
 * removal on the test's after hook. Activation tests point spawned
 * installers at this repo through the gitDir option, so a config write can
 * only land here.
 * @param {TestContext} t The node:test context of the calling test.
 * @returns {{dir: string, gitDir: string}} The scratch dir and its .git dir.
 */
function scratchRepo(t: TestContext): { dir: string; gitDir: string } {
  const dir = freshScratch(t)
  execFileSync("git", ["init", "-q", dir])
  return { dir, gitDir: join(dir, ".git") }
}

/**
 * Reads one key from the scratch repo's git config with the same env
 * isolation the spawns use, so the result cannot come from a global config.
 * @param {string} gitDir Absolute path of the scratch repo's .git dir.
 * @param {string} key The config key to read.
 * @returns {string} The trimmed value, `""` when the key is unset.
 */
function readGitConfig(gitDir: string, key: string): string {
  const res = spawnSync("git", ["config", "--get", key], {
    encoding: "utf8",
    env: { ...process.env, ...gitIsolationEnv(gitDir) },
  })
  return res.status === 0 ? res.stdout.trim() : ""
}

/**
 * Sets one key in the scratch repo's git config with the same env
 * isolation the spawns use.
 * @param {string} gitDir Absolute path of the scratch repo's .git dir.
 * @param {string} key The config key to set.
 * @param {string} value The value to write.
 * @returns {void}
 */
function writeGitConfig(gitDir: string, key: string, value: string): void {
  execFileSync("git", ["config", key, value], {
    env: { ...process.env, ...gitIsolationEnv(gitDir) },
  })
}

/**
 * Installs the repo's own default manifest under a temp HOME so a later
 * `--check` isolates the hooksPath signal (a fresh HOME otherwise fails the
 * check on missing install entries before the probe even runs). The spawn
 * is pinned to a scratch git repo so its activation step can never write
 * the working clone's real git config.
 * @param {TestContext} t The node:test context of the calling test.
 * @returns {string} The temp HOME the install wrote into.
 */
function installedHome(t: TestContext): string {
  const home = freshScratch(t)
  const { gitDir } = scratchRepo(t)
  const install = spawnWithHooksPath([], home, EXPECTED, { gitDir })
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

/** Install mode activates an unset hooksPath in the clone it runs against. */
test("init: an unset hooksPath inside a git clone is activated", (t) => {
  const { gitDir } = scratchRepo(t)
  const res = spawnDefaults(["--manifest", join(repoRoot, "install.json")], {
    home: freshScratch(t),
    gitDir,
  })
  assert.equal(res.status, 0, res.stderr)
  assert.ok(res.stdout.includes(`install: hooksPath set to ${EXPECTED}`), res.stdout)
  assert.equal(readGitConfig(gitDir, "core.hooksPath"), EXPECTED)
})

/** An already-active hooksPath produces a no-op note and no config write. */
test("init: an already-active hooksPath is a no-op note", (t) => {
  const { gitDir } = scratchRepo(t)
  writeGitConfig(gitDir, "core.hooksPath", EXPECTED)
  const res = spawnDefaults(["--manifest", join(repoRoot, "install.json")], {
    home: freshScratch(t),
    gitDir,
  })
  assert.equal(res.status, 0, res.stderr)
  assert.ok(res.stdout.includes(`install: hooksPath ${EXPECTED} (already active)`), res.stdout)
  assert.equal(readGitConfig(gitDir, "core.hooksPath"), EXPECTED)
})

/** A divergent hooksPath is reported with the shared caveat and left in place. */
test("init: a divergent hooksPath is reported and left in place", (t) => {
  const { gitDir } = scratchRepo(t)
  writeGitConfig(gitDir, "core.hooksPath", ".githooks")
  const res = spawnDefaults(["--manifest", join(repoRoot, "install.json")], {
    home: freshScratch(t),
    gitDir,
  })
  assert.equal(res.status, 0, res.stderr)
  assert.ok(
    res.stdout.includes(
      `install: hooksPath is ".githooks", left in place (activate with: npm run hooks to replace it; ${HOOKS_CAVEAT})`,
    ),
    res.stdout,
  )
  assert.equal(readGitConfig(gitDir, "core.hooksPath"), ".githooks")
})

/** --copy mode activates the same as symlink mode. */
test("init: --copy activates the same as symlink mode", (t) => {
  const { gitDir } = scratchRepo(t)
  const res = spawnDefaults(["--copy", "--manifest", join(repoRoot, "install.json")], {
    home: freshScratch(t),
    gitDir,
  })
  assert.equal(res.status, 0, res.stderr)
  assert.equal(readGitConfig(gitDir, "core.hooksPath"), EXPECTED)
})

/** Uninstall mode never activates: no hooksPath output and no config write. */
test("init: --uninstall never activates", (t) => {
  const { gitDir } = scratchRepo(t)
  const res = spawnDefaults(["--uninstall", "--manifest", join(repoRoot, "install.json")], {
    home: freshScratch(t),
    gitDir,
  })
  assert.equal(res.status, 0, res.stderr)
  assert.doesNotMatch(res.stdout + res.stderr, /install: hooksPath/)
  assert.equal(readGitConfig(gitDir, "core.hooksPath"), "")
})

/** Outside a git repository activation is skipped with a note and writes nothing. */
test("init: outside a git repository activation is skipped with a note", (t) => {
  const home = freshScratch(t)
  writeFileSync(join(home, "gitconfig-global"), "")
  const res = spawnSync(
    process.execPath,
    [join(repoRoot, "scripts/install.mjs"), "--manifest", join(repoRoot, "install.json")],
    {
      encoding: "utf8",
      env: {
        ...process.env,
        HOME: home,
        GIT_DIR: join(home, "absent", ".git"),
        GIT_CONFIG_GLOBAL: join(home, "gitconfig-global"),
        GIT_CONFIG_SYSTEM: "/dev/null",
      },
    },
  )
  assert.equal(res.status, 0, res.stderr)
  assert.ok(
    res.stdout.includes("install: hooksPath not activated (git unavailable or not a repository)"),
    res.stdout,
  )
})

/** A synthetic manifest never reaches activation, so git config is untouched. */
test("init: a synthetic manifest never touches git config", (t) => {
  const { gitDir } = scratchRepo(t)
  const home = freshScratch(t)
  const manifest = singleEntryManifest(home, "link", SRC, DEST)
  const res = spawnDefaults(["--manifest", manifest], { home, gitDir })
  assert.equal(res.status, 0, res.stderr)
  assert.doesNotMatch(res.stdout + res.stderr, /install: hooksPath/)
  assert.equal(readGitConfig(gitDir, "core.hooksPath"), "")
})

/** Check mode still reports unset drift against a git clone and still writes nothing. */
test("check: an unset hooksPath still fails without writing", (t) => {
  const { gitDir } = scratchRepo(t)
  const res = spawnDefaults(["--check", "--manifest", join(repoRoot, "install.json")], {
    home: freshScratch(t),
    gitDir,
  })
  assert.equal(res.status, 1)
  assert.ok(res.stderr.includes(UNSET_FINDING), res.stderr)
  assert.equal(readGitConfig(gitDir, "core.hooksPath"), "")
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
