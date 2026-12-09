/**
 * @fileoverview Anchor-sink surface tests (the file-journal tamper matrix
 * rows they grew out of are re-expressed over the DB fold): git-note and
 * commit-trailer at the interface level against real throwaway git repos,
 * and a negative-control plugin sink that participates in (and can fail)
 * verification, in-process and through the real `prov --verify` CLI.
 *
 * All fixtures live in temp dirs under the OS temp dir; the spawned CLI is
 * read-only.
 */

import { test } from "node:test"
import assert from "node:assert/strict"
import { spawnSync, execFileSync } from "node:child_process"
import type { StdioOptions } from "node:child_process"
import { mkdirSync, mkdtempSync, appendFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

import { merkleRoot, recordHash } from "../../src/journal/chain.ts"
import {
  commitTrailerSink,
  gitNoteSink,
  publishRefs,
  resolveAnchorSinks,
  sessionStateSink,
  verifyAnchors,
} from "../../src/journal/anchor.ts"
import { verifyJournalChain } from "../../src/journal/verify.ts"
import type { AnchorRef } from "../../src/util/types.ts"

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..")
const provScript = join(repoRoot, "scripts", "prov.mjs")

/**
 * Runs `prov --verify` against a temp metrics dir. The spawned CLI reads a
 * temp config (an empty JSON object by default) instead of the developer's
 * real `~/.config/opencode/turnstile.json` (the `isolatedEnv()` pattern in
 * tests/helpers.ts), so config resolution stays hermetic.
 * @param dir The metrics directory to verify.
 * @param config The config object written to the hermetic temp config file.
 * @returns The spawn result with stdout coerced to string.
 */
function runProvVerify(dir: string, config: Record<string, unknown> = {}) {
  const cfgDir = mkdtempSync(join(tmpdir(), "turnstile-tamper-cfg-"))
  const configPath = join(cfgDir, "empty-config.json")
  writeFileSync(configPath, JSON.stringify(config))
  try {
    return spawnSync(process.execPath, [provScript, "--verify"], {
      env: { ...process.env, TURNSTILE_CONFIG: configPath, TURNSTILE_HOME: dir },
      encoding: "utf8",
    })
  } finally {
    rmSync(cfgDir, { recursive: true, force: true })
  }
}

/**
 * Normalizes the spawn exit code across Node builds.
 * @param res The spawnSync result.
 * @returns The numeric exit code, or -1 when the process did not exit cleanly.
 */
function code(res: { status: number | null; exitCode?: number | null }): number {
  return res.status ?? res.exitCode ?? -1
}

/**
 * Builds an honest chained journal every anchor test starts from: ten
 * chained gate rows with a Merkle epoch commit every four data rows, the
 * partial epoch closed, and every committed epoch's ref published to the
 * session-state store (the same bytes and refs the chained write path
 * produces).
 * @returns The temp metrics directory (caller removes it).
 */
async function buildHonestJournal(): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), "turnstile-tamper-matrix-"))
  const family = join(dir, "opencode")
  const file = join(family, "turnstile.jsonl")
  mkdirSync(family, { recursive: true })
  const refs: AnchorRef[] = []
  let prevHash = ""
  let seq = 0
  let leaves: string[] = []
  let epochIndex = 0
  const append = (payload: Record<string, unknown>): string => {
    const ts = "2026-01-01T10:00:00.000Z"
    const data = { ...payload, ts }
    const hash = recordHash(prevHash, ts, data)
    appendFileSync(file, JSON.stringify({ ...data, seq, prevHash, hash }) + "\n")
    prevHash = hash
    seq++
    return hash
  }
  const closeEpoch = (): void => {
    const ts = "2026-01-01T10:00:01.000Z"
    const root = merkleRoot(leaves)
    const head = leaves[leaves.length - 1]!
    append({
      type: "chain-epoch",
      source: "shared",
      epoch: epochIndex,
      count: leaves.length,
      root,
      head,
    })
    refs.push({ sink: "", source: "shared", epoch: epochIndex, root, head, ts })
    epochIndex++
    leaves = []
  }
  for (let i = 0; i < 10; i++) {
    leaves.push(append({ type: "gate", sessionID: "p1", result: "PASS", i }))
    if (leaves.length === 4) closeEpoch()
  }
  closeEpoch()
  const errors = await publishRefs(
    [sessionStateSink({ metricsDir: family, projectDir: dir })],
    refs,
  )
  assert.deepEqual(errors, [])
  return dir
}

/** The empty git config file backing the hermetic git env — created lazily
 *  so it exists on every platform git runs on (unlike a device path). */
let emptyGitConfigFile: string | undefined

/**
 * Lazily creates (once) an empty temp file for git's global/system config
 * and registers its cleanup with the test run.
 * @returns The path of the empty config file.
 */
function emptyGitConfig(): string {
  if (emptyGitConfigFile === undefined) {
    const dir = mkdtempSync(join(tmpdir(), "turnstile-tamper-gitcfg-"))
    emptyGitConfigFile = join(dir, "empty-config")
    writeFileSync(emptyGitConfigFile, "")
    test.after(() => rmSync(dir, { recursive: true, force: true }))
  }
  return emptyGitConfigFile
}

/** The git env that isolates the sink tests from the developer's global and
 *  system git config.
 *  @returns The hermetic env map. */
function hermeticGitEnv(): Record<string, string> {
  const empty = emptyGitConfig()
  return { ...process.env, GIT_CONFIG_GLOBAL: empty, GIT_CONFIG_SYSTEM: empty }
}

/**
 * The execution seam the git-backed sinks run under in this file: real
 * execFileSync with the hermetic git env, so no user git config leaks in.
 * @param command The command to run.
 * @param args The argv array.
 * @param options Optional child options (cwd, timeout, stdio).
 * @returns The command's stdout as a string.
 */
function hermeticExec(
  command: string,
  args: ReadonlyArray<string>,
  options?: { cwd?: string; timeout?: number; stdio?: StdioOptions },
): string {
  return String(execFileSync(command, args, { ...options, env: hermeticGitEnv() }))
}

/**
 * Creates a throwaway git repo with one commit, configured hermetically
 * (repo-local identity, global/system config pointed at an empty temp file).
 * @returns The repo directory (caller removes it).
 */
function initHermeticRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "turnstile-tamper-git-"))
  const run = (args: string[]): void => {
    execFileSync("git", args, { cwd: dir, env: hermeticGitEnv() })
  }
  run(["init", "-q"])
  run(["config", "user.email", "t@t"])
  run(["config", "user.name", "t"])
  writeFileSync(join(dir, "f.txt"), "x")
  run(["add", "f.txt"])
  run(["commit", "-q", "-m", "init"])
  return dir
}

/**
 * Builds a test anchor ref.
 * @param overrides Field overrides.
 * @returns The ref.
 */
function testRef(overrides: Partial<AnchorRef> = {}): AnchorRef {
  return {
    sink: "",
    source: "shared",
    epoch: 0,
    root: "root-0",
    head: "head-0",
    ts: "2026-01-01T00:00:00.000Z",
    ...overrides,
  }
}

/**
 * Removes a temp dir and a repo dir, ignoring absence.
 * @param dirs The directories to remove.
 */
function cleanup(...dirs: string[]): void {
  for (const d of dirs) rmSync(d, { recursive: true, force: true })
}

test("git-note sink publishes a real note and verifies ok, then mismatch on a foreign head", async () => {
  const metricsDir = mkdtempSync(join(tmpdir(), "turnstile-tamper-metrics-"))
  const projectDir = initHermeticRepo()
  try {
    const sink = gitNoteSink({ metricsDir, projectDir }, hermeticExec)
    sink.publish(testRef())
    const notes = execFileSync("git", ["notes", "--ref=refs/notes/turnstile", "list"], {
      cwd: projectDir,
      env: hermeticGitEnv(),
    }).toString()
    assert.match(notes, /\S/, "the note exists in refs/notes/turnstile")
    assert.deepEqual(await sink.verify(testRef()), { status: "ok", anchoredAt: testRef().ts })
    assert.equal((await sink.verify(testRef({ head: "f".repeat(64) }))).status, "mismatch")
  } finally {
    cleanup(metricsDir, projectDir)
  }
})

test("commit-trailer sink: missing before the trailer, ok after, mismatch on a foreign head", async () => {
  const metricsDir = mkdtempSync(join(tmpdir(), "turnstile-tamper-metrics-"))
  const projectDir = initHermeticRepo()
  try {
    const sink = commitTrailerSink({ metricsDir, projectDir }, hermeticExec)
    sink.publish(testRef())
    assert.equal((await sink.verify(testRef())).status, "missing")
    const trailer = "Turnstile-Anchor: source=shared epoch=0 root=root-0 head=head-0"
    execFileSync("git", ["commit", "-q", "--allow-empty", "-m", `landing\n\n${trailer}`], {
      cwd: projectDir,
      env: hermeticGitEnv(),
    })
    assert.deepEqual(await sink.verify(testRef()), { status: "ok", anchoredAt: testRef().ts })
    assert.equal((await sink.verify(testRef({ head: "f".repeat(64) }))).status, "mismatch")
  } finally {
    cleanup(metricsDir, projectDir)
  }
})

/**
 * The negative-control plugin source: a registered external sink whose verify
 * rejects any head it did not publish itself. Shared by the in-process test
 * and the CLI-level test so both exercise the same module bytes.
 */
const NEGATIVE_CONTROL_SINK_MJS = `export default () => {
  const published = new Map()
  return {
    id: "negative-control",
    trustDomain: "external",
    publish(ref) { published.set(ref.source + "#" + ref.epoch, ref) },
    verify(ref) {
      const hit = published.get(ref.source + "#" + ref.epoch)
      if (!hit || hit.head !== ref.head) {
        return { status: "mismatch", detail: "head not published by this sink" }
      }
      return { status: "ok", anchoredAt: ref.ts }
    },
  }
}
`

test("a plugin anchor sink participates in verification and can fail it", async () => {
  const dir = await buildHonestJournal()
  try {
    const mod = join(dir, "negative-control-sink.mjs")
    writeFileSync(mod, NEGATIVE_CONTROL_SINK_MJS)
    const { sinks, warnings } = await resolveAnchorSinks(
      [{ plugin: pathToFileURL(mod).href, options: {} }],
      { metricsDir: join(dir, "opencode"), projectDir: dir },
    )
    assert.deepEqual(warnings, [])
    assert.equal(sinks.length, 1)
    const sink = sinks[0]!
    // Before the plugin publishes anything, its mismatch verdict fails the
    // full verify — the extension point participates in verification.
    const before = await verifyJournalChain({ metricsDir: join(dir, "opencode"), sinks: [sink] })
    assert.equal(before.ok, false)
    const errors = await publishRefs([sink], before.refs)
    assert.deepEqual(errors, [])
    const after = await verifyJournalChain({ metricsDir: join(dir, "opencode"), sinks: [sink] })
    assert.equal(after.ok, true, "the plugin vouches for the refs it published")
    const { weakest } = await verifyAnchors([sink], [{ ...before.refs[0]!, head: "f".repeat(64) }])
    assert.equal(weakest[0]!.domain, null, "a mismatched head is unanchored")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a mismatched plugin sink fails the real prov --verify CLI", async () => {
  const dir = await buildHonestJournal()
  try {
    const mod = join(dir, "negative-control-sink.mjs")
    writeFileSync(mod, NEGATIVE_CONTROL_SINK_MJS)
    // Pins the CLI's standalone anchor-sink mirror (scripts/chain-read.mjs):
    // it resolves a {plugin} selection from the config file, loads the module,
    // and folds its mismatch verdict into the exit-1 report — the CLI-side
    // counterpart of the in-process negative control above. The positive
    // ("ok") direction cannot cross the process boundary here: the plugin's
    // published refs live in an in-process Map, so a spawned CLI always sees
    // an unpublished head. The ok-direction equivalence is pinned in-process
    // by the test above, and the builtin sinks' CLI coverage lives in the
    // matrix rows 0-9.
    const r = runProvVerify(dir, {
      tamperEvidence: { anchor: [{ plugin: pathToFileURL(mod).href, options: {} }] },
    })
    assert.equal(code(r), 1, r.stdout)
    assert.match(r.stdout, /unanchored: shared#\d+: head not published by this sink/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
