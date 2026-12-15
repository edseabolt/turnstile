/**
 * @fileoverview Integration tests for the installer's `core.hooksPath`
 * handling in scripts/install.mjs: the check probe (which runs only when
 * the repo's own default manifest is checked, the `npm run ci:installed`
 * path) and the install-mode activation that `npm run init` performs
 * against a git clone. The probe's git config read is driven
 * deterministically through the `GIT_CONFIG_COUNT` command-line config
 * channel, which outranks the local config, so both check branches are
 * exercised regardless of whether the working clone itself has activated
 * the shipped hook family. The installer deliberately ignores the
 * GIT_DIR/GIT_WORK_TREE/GIT_INDEX_FILE environment variables (they would
 * let an exported value redirect its probe and write to a foreign repo),
 * so the activation tests cannot point it at a scratch clone through the
 * environment; instead they stage a copy of the real installer inside a
 * scratch clone, which makes the scratch clone the copy's repoRoot and
 * exercises the real gate logic (repoRoot versus the work-tree top). A
 * file-reading pin keeps the exact unset finding text and the `hooks` npm
 * script name from drifting apart.
 */

import { test } from "node:test"
import assert from "node:assert/strict"
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs"
import { execFileSync, spawnSync } from "node:child_process"
import type { SpawnSyncReturns } from "node:child_process"
import { dirname, join } from "node:path"
import type { TestContext } from "node:test"

import { freshScratch, repoRoot, writeManifest } from "../support/install-harness.ts"

/** The hooksPath value the shipped hook family expects. */
const EXPECTED = "scripts/git-hooks"

/** The exact unset finding text the check prints on stderr. */
const UNSET_FINDING = "check: hooksPath not set to scripts/git-hooks (run: npm run hooks)"

/** The shared caveat text both the divergent finding and the activation note carry. */
const HOOKS_CAVEAT = "this disables any hooks framework configured there"

/**
 * Builds the git-isolation env block for a scratch repository, used by the
 * test's own git commands (not by installer spawns): GIT_DIR and
 * GIT_WORK_TREE pin those commands to the scratch repo, and blank
 * global/system config files keep a developer's own core.hooksPath out of
 * the result. The blank global file is created on demand because a missing
 * GIT_CONFIG_GLOBAL file is fatal for git.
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
 * highest-precedence config source, above the clone's local config). Used
 * by the check-mode tests, which never write; the injection also keeps any
 * default-manifest apply spawn's activation probe reading already-active,
 * so no spawn here can write the working clone's git config.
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
 * Creates a scratch dir initialized as a git repository and registers its
 * removal on the test's after hook.
 * @param {TestContext} t The node:test context of the calling test.
 * @returns {{dir: string, gitDir: string}} The scratch dir and its .git dir.
 */
function scratchRepo(t: TestContext): { dir: string; gitDir: string } {
  const dir = freshScratch(t)
  // The init spawn strips the repo-selection variables so an exported
  // GIT_DIR or GIT_COMMON_DIR cannot reinitialize a foreign repo instead
  // of the scratch dir.
  execFileSync("git", ["init", "-q", dir], { env: repoSelectionFreeEnv() })
  return { dir, gitDir: join(dir, ".git") }
}

/**
 * Builds a copy of process.env without the repo-selection variables, for
 * the test's own git commands that must operate on the paths given to them
 * (git init) rather than on whatever an exported variable names.
 * @returns {Record<string, string|undefined>} The stripped env.
 */
function repoSelectionFreeEnv(): Record<string, string | undefined> {
  const env = { ...process.env }
  for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE"])
    delete env[key]
  return env
}

/**
 * Stages a standalone copy of the real installer inside the given dir,
 * making that dir the copy's repoRoot: scripts/install.mjs plus a minimal
 * install.json (one real link, since an empty manifest is rejected) and a
 * package.json. Spawning the copy drives the installer's real gate logic
 * (default manifest, uninstall guard, work-tree top) against an arbitrary
 * clone shape without ever pointing its git calls at the working clone.
 * @param {string} pkgDir The dir that becomes the copy's repoRoot.
 * @returns {string} Absolute path of the copied install.mjs.
 */
function stageInstallerCopy(pkgDir: string): string {
  mkdirSync(join(pkgDir, "scripts"), { recursive: true })
  copyFileSync(join(repoRoot, "scripts", "install.mjs"), join(pkgDir, "scripts", "install.mjs"))
  writeFileSync(
    join(pkgDir, "install.json"),
    JSON.stringify({
      mode: "link",
      ledger: "~/ledger.json",
      links: [{ src: "install.json", dest: "~/staged-install.json" }],
    }),
  )
  writeFileSync(join(pkgDir, "package.json"), JSON.stringify({ version: "0.0.0-test" }))
  return join(pkgDir, "scripts", "install.mjs")
}

/**
 * Spawns a staged installer copy with the given args under a temp HOME,
 * with optional extra env entries merged in. The installer path is
 * resolved through realpath first: node does not realpath process.argv[1]
 * while import.meta.url is realpath'd, so an unresolved macOS tmpdir path
 * (a /var/folders or /tmp symlink) would fail the installer's
 * run-as-script guard and exit 0 without running main.
 * @param {string} installer Absolute path of the copied install.mjs.
 * @param {string[]} args CLI args for the copy.
 * @param {string} home The temp HOME to pin in the child env.
 * @param {Record<string, string>} [extraEnv] Additional env entries for the child.
 * @returns {SpawnSyncReturns<string>} The spawn result with utf8 stdout/stderr.
 */
function spawnCopy(
  installer: string,
  args: string[],
  home: string,
  extraEnv: Record<string, string> = {},
): SpawnSyncReturns<string> {
  return spawnSync(process.execPath, [realpathSync(installer), ...args], {
    encoding: "utf8",
    env: { ...process.env, HOME: home, ...extraEnv },
  })
}

/**
 * Reads one key from a scratch repo's git config with the same env
 * isolation the test's own git commands use, so the result cannot come
 * from a global config.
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
 * Sets one key in a scratch repo's git config with the same env isolation
 * the test's own git commands use.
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
 * check on missing install entries before the probe even runs). The
 * command-line config injection keeps the install spawn's activation probe
 * (it reaches the default-manifest apply path) reading already-active, so
 * it can never write the working clone's real git config.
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

/** Install mode activates an unset hooksPath in the clone the installer sits in. */
test("init: an unset hooksPath inside a git clone is activated", (t) => {
  const { dir, gitDir } = scratchRepo(t)
  const res = spawnCopy(stageInstallerCopy(dir), [], freshScratch(t))
  assert.equal(res.status, 0, res.stderr)
  assert.ok(res.stdout.includes(`install: hooksPath set to ${EXPECTED}`), res.stdout)
  assert.equal(readGitConfig(gitDir, "core.hooksPath"), EXPECTED)
})

/** An already-active hooksPath produces a no-op note and no config write. */
test("init: an already-active hooksPath is a no-op note", (t) => {
  const { dir, gitDir } = scratchRepo(t)
  writeGitConfig(gitDir, "core.hooksPath", EXPECTED)
  const res = spawnCopy(stageInstallerCopy(dir), [], freshScratch(t))
  assert.equal(res.status, 0, res.stderr)
  assert.ok(res.stdout.includes(`install: hooksPath ${EXPECTED} (already active)`), res.stdout)
  assert.equal(readGitConfig(gitDir, "core.hooksPath"), EXPECTED)
})

/** A divergent hooksPath is reported with the shared caveat and left in place. */
test("init: a divergent hooksPath is reported and left in place", (t) => {
  const { dir, gitDir } = scratchRepo(t)
  writeGitConfig(gitDir, "core.hooksPath", ".githooks")
  const res = spawnCopy(stageInstallerCopy(dir), [], freshScratch(t))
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
  const { dir, gitDir } = scratchRepo(t)
  const res = spawnCopy(stageInstallerCopy(dir), ["--copy"], freshScratch(t))
  assert.equal(res.status, 0, res.stderr)
  assert.equal(readGitConfig(gitDir, "core.hooksPath"), EXPECTED)
})

/** Uninstall mode never activates: no hooksPath output and no config write. */
test("init: --uninstall never activates", (t) => {
  const { dir, gitDir } = scratchRepo(t)
  const res = spawnCopy(stageInstallerCopy(dir), ["--uninstall"], freshScratch(t))
  assert.equal(res.status, 0, res.stderr)
  assert.doesNotMatch(res.stdout + res.stderr, /install: hooksPath/)
  assert.equal(readGitConfig(gitDir, "core.hooksPath"), "")
})

/** Outside a git repository activation is skipped with a note and writes nothing. */
test("init: outside a git repository activation is skipped with a note", (t) => {
  const dir = freshScratch(t)
  const res = spawnCopy(stageInstallerCopy(dir), [], freshScratch(t))
  assert.equal(res.status, 0, res.stderr)
  assert.ok(
    res.stdout.includes(
      "install: hooksPath not activated (git unavailable, not a repository, or not this clone's work-tree top)",
    ),
    res.stdout,
  )
})

/** A nested package install (the published-package shape) skips activation and leaves the host clone untouched. */
test("init: a nested package install never writes the host clone's config", (t) => {
  const { dir, gitDir } = scratchRepo(t)
  const nested = stageInstallerCopy(join(dir, "node_modules", "opencode-turnstile"))
  const res = spawnCopy(nested, [], freshScratch(t))
  assert.equal(res.status, 0, res.stderr)
  assert.ok(
    res.stdout.includes(
      "install: hooksPath not activated (git unavailable, not a repository, or not this clone's work-tree top)",
    ),
    res.stdout,
  )
  assert.equal(readGitConfig(gitDir, "core.hooksPath"), "")
})

/** An exported GIT_DIR or GIT_COMMON_DIR cannot redirect the installer's probe or write away from its own clone. */
test("init: an exported GIT_DIR cannot redirect the probe or the write", (t) => {
  const host = scratchRepo(t)
  const foreign = scratchRepo(t)
  const installer = stageInstallerCopy(host.dir)
  const res = spawnCopy(installer, [], freshScratch(t), {
    GIT_DIR: foreign.gitDir,
    GIT_WORK_TREE: foreign.dir,
    GIT_COMMON_DIR: foreign.gitDir,
  })
  assert.equal(res.status, 0, res.stderr)
  assert.ok(res.stdout.includes(`install: hooksPath set to ${EXPECTED}`), res.stdout)
  assert.equal(readGitConfig(host.gitDir, "core.hooksPath"), EXPECTED)
  assert.equal(readGitConfig(foreign.gitDir, "core.hooksPath"), "")
})

/** A synthetic manifest never reaches activation, so git config is untouched. */
test("init: a synthetic manifest never touches git config", (t) => {
  const { dir, gitDir } = scratchRepo(t)
  const home = freshScratch(t)
  const manifest = writeManifest(home, {
    mode: "link",
    ledger: "~/ledger.json",
    links: [{ src: "install.json", dest: "~/staged-install.json" }],
  })
  const res = spawnCopy(stageInstallerCopy(dir), ["--manifest", manifest], home)
  assert.equal(res.status, 0, res.stderr)
  assert.doesNotMatch(res.stdout + res.stderr, /install: hooksPath/)
  assert.equal(readGitConfig(gitDir, "core.hooksPath"), "")
})

/** Check mode still reports unset drift against a git clone and still writes nothing. */
test("check: an unset hooksPath still fails without writing", (t) => {
  const { dir, gitDir } = scratchRepo(t)
  const res = spawnCopy(stageInstallerCopy(dir), ["--check"], freshScratch(t))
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
