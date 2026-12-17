/**
 * @fileoverview Anchor-sink surface tests and the database tamper matrix:
 * the honest journal is seeded through the storage port, mutations run
 * through a raw second connection (exactly what the port cannot do), and
 * the verify fold must detect every one. The git-note and commit-trailer
 * sinks run at the interface level against real throwaway git repos, a
 * negative-control plugin sink participates in (and can fail) verification
 * in-process and through the real `prov --verify` CLI.
 *
 * All fixtures live in temp dirs under the OS temp dir; the spawned CLI is
 * read-only.
 */

import { test } from "node:test"
import assert from "node:assert/strict"
import { spawnSync, execFileSync } from "node:child_process"
import type { StdioOptions } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { DatabaseSync } from "node:sqlite"

import { closeDatabase, openDatabase } from "../../src/journal/db.ts"
import type { OpenedDatabase } from "../../src/journal/db.ts"
import {
  commitTrailerSink,
  gitNoteSink,
  publishRefs,
  resolveAnchorSinks,
  sessionStateSink,
  verifyAnchors,
} from "../../src/journal/anchor.ts"
import { verifyJournalChain } from "../../src/journal/verify.ts"
import { canonicalJson, recordHash } from "../../src/journal/chain.ts"
import type { AnchorRef } from "../../src/util/types.ts"
import { chainSeeder, stubStore } from "../support/helpers.ts"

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
 * Builds an honest journal database through the storage port: ten chained
 * gate rows with a Merkle epoch commit every four data rows, the partial
 * epoch closed, and every committed epoch's ref recorded in the anchors
 * table (the session-state leg, the same rows and refs the chained write
 * path produces). Parameterized by harness so the matrix runs its core
 * mutations against both the OpenCode and the Claude Code family shape.
 * @param harness The harness data key the family is seeded under.
 * @returns The opened database, its temp dir, and the committed refs.
 */
function buildHonestDb(harness: string = "opencode"): {
  opened: OpenedDatabase
  dir: string
  refs: AnchorRef[]
} {
  const dir = mkdtempSync(join(tmpdir(), "turnstile-tamper-matrix-"))
  const opened = openDatabase(join(dir, "turnstile.db"))
  const seed = chainSeeder(opened.store, harness, "shared", 4)
  for (let i = 0; i < 10; i++) {
    seed.append({ type: "gate", sessionID: "p1", result: "PASS", i })
  }
  seed.closeEpoch()
  for (const ref of seed.refs) {
    opened.store.recordAnchor({
      harness,
      source: ref.source,
      epoch: ref.epoch,
      sink: "session-state",
      root: ref.root,
      head: ref.head,
      ts: ref.ts,
    })
  }
  return { opened, dir, refs: seed.refs }
}

/**
 * Re-chains the tail from a row: recomputes every later row's hash from the
 * running previous hash, the consistent-rechain half of a forge whose
 * mutated row's own hash had to change.
 * @param db The raw database connection.
 * @param fromSeq The seq to start re-chaining at.
 * @param prevHash The mutated row's new hash.
 */
function rechainTailFrom(db: DatabaseSync, fromSeq: number, prevHash: string): void {
  const rows = db
    .prepare("SELECT seq, ts, payload FROM entries WHERE seq >= ? ORDER BY seq")
    .all(fromSeq) as Array<{ seq: number; ts: string; payload: string }>
  let prev = prevHash
  for (const r of rows) {
    const hash = recordHash(prev, r.ts, JSON.parse(r.payload))
    db.prepare("UPDATE entries SET prev_hash = ?, hash = ? WHERE seq = ?").run(prev, hash, r.seq)
    prev = hash
  }
}

/**
 * Runs one raw mutation against the database file from a second connection
 * (tampering is exactly what the storage port cannot do).
 * @param dbPath The database file path.
 * @param mutate The raw mutation.
 */
function tamperRaw(dbPath: string, mutate: (db: DatabaseSync) => void): void {
  const db = new DatabaseSync(dbPath)
  try {
    mutate(db)
  } finally {
    db.close()
  }
}

/**
 * Builds an honest chained file journal for the `prov --verify` CLI leg:
 * the CLI's standalone fold mirror still reads the legacy file world (until
 * the scripts port to the database), so its fixture is a hand-seeded JSONL
 * journal with the same bytes the chained write path used to produce. The
 * CLI test's verdict comes from its configured plugin sink alone, so no
 * session-state store is seeded.
 * @returns The temp metrics directory (caller removes it).
 */
function buildHonestFileJournal(): string {
  const dir = mkdtempSync(join(tmpdir(), "turnstile-tamper-matrix-"))
  const opened = openDatabase(join(dir, "turnstile.db"))
  try {
    const seeder = chainSeeder(opened.store, "opencode", "shared", 4)
    for (let i = 0; i < 10; i++) {
      seeder.append({ type: "gate", sessionID: "p1", result: "PASS", i })
    }
    seeder.closeEpoch()
  } finally {
    closeDatabase(opened)
  }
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
  const projectDir = initHermeticRepo()
  try {
    const sink = gitNoteSink({ projectDir }, hermeticExec)
    sink.publish(testRef())
    const notes = execFileSync("git", ["notes", "--ref=refs/notes/turnstile", "list"], {
      cwd: projectDir,
      env: hermeticGitEnv(),
    }).toString()
    assert.match(notes, /\S/, "the note exists in refs/notes/turnstile")
    assert.deepEqual(await sink.verify(testRef()), { status: "ok", anchoredAt: testRef().ts })
    assert.equal((await sink.verify(testRef({ head: "f".repeat(64) }))).status, "mismatch")
  } finally {
    cleanup(projectDir)
  }
})

test("commit-trailer sink: missing before the trailer, ok after, mismatch on a foreign head", async () => {
  const projectDir = initHermeticRepo()
  try {
    const sink = commitTrailerSink({ projectDir }, hermeticExec)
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
    cleanup(projectDir)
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

test("an honest DB journal folds ok and every anchored ref verifies", async () => {
  const { opened, dir } = buildHonestDb()
  try {
    const sink = sessionStateSink({
      store: opened.store,
      harness: "opencode",
      projectDir: dir,
    })
    const report = await verifyJournalChain({ store: opened.store, sinks: [sink] })
    assert.equal(report.ok, true)
    assert.equal(report.families.length, 1)
    assert.equal(report.families[0]!.source, "opencode/shared")
    assert.equal(report.refs.length, 3, "epochs 0, 1, and the closed partial epoch 2")
    assert.ok(report.weakest.every((w) => w.domain === "host"))
  } finally {
    closeDatabase(opened)
    rmSync(dir, { recursive: true, force: true })
  }
})

test("an honest Claude Code family folds ok and its anchored refs verify", async () => {
  const { opened, dir } = buildHonestDb("claude-code")
  try {
    const sink = sessionStateSink({
      store: opened.store,
      harness: "claude-code",
      projectDir: dir,
    })
    const report = await verifyJournalChain({ store: opened.store, sinks: [sink] })
    assert.equal(report.ok, true)
    assert.equal(report.families[0]!.source, "claude-code/shared")
    assert.equal(report.refs.length, 3, "epochs 0, 1, and the closed partial epoch 2")
    assert.ok(report.weakest.every((w) => w.domain === "host"))
  } finally {
    closeDatabase(opened)
    rmSync(dir, { recursive: true, force: true })
  }
})

test("payload, epoch-root, and prefix-truncation mutations are detected", async () => {
  // Each mutation runs against a freshly seeded honest database: the fold
  // reports the first break, so a shared fixture would only ever show one.
  const mutations: Array<{ name: string; mutate: (db: DatabaseSync) => void; detail: RegExp }> = [
    {
      name: "payload edit",
      mutate: (db) => {
        const row = db.prepare("SELECT payload FROM entries WHERE seq = 1").get() as {
          payload: string
        }
        const payload = JSON.parse(row.payload) as Record<string, unknown>
        payload.result = "FORGED"
        db.prepare("UPDATE entries SET payload = ? WHERE seq = 1").run(canonicalJson(payload))
      },
      detail: /hash mismatch/,
    },
    {
      name: "epoch root re-signed",
      mutate: (db) => {
        // Every complete epoch window is root-verified: a genuine chain start
        // (unstamped, empty prev_hash) is not a trust root, so an honestly
        // re-signed epoch row carrying a stale declared root is caught by
        // the root check. The mutation targets epoch 1's commit row.
        const rows = db
          .prepare(
            "SELECT payload, prev_hash, ts FROM entries WHERE type = 'chain-epoch' ORDER BY seq",
          )
          .all() as Array<{ payload: string; prev_hash: string; ts: string }>
        const row = rows
          .map((r) => ({ ...r, parsed: JSON.parse(r.payload) as Record<string, unknown> }))
          .find((r) => r.parsed.epoch === 1)!
        row.parsed.root = "forged-root"
        db.prepare("UPDATE entries SET payload = ?, hash = ? WHERE prev_hash = ?").run(
          canonicalJson(row.parsed),
          recordHash(row.prev_hash, row.ts, row.parsed),
          row.prev_hash,
        )
      },
      detail: /epoch root\/head mismatch/,
    },
    {
      name: "prefix truncation without a stamp",
      mutate: (db) => {
        db.prepare("DELETE FROM entries WHERE seq <= 2").run()
      },
      detail: /prevHash mismatch/,
    },
    {
      name: "epoch-0 root forge with the tail re-chained",
      mutate: (db) => {
        // The formerly-blind spot: re-sign the epoch-0 commit row honestly
        // around a stale declared root and re-chain every later row, so the
        // per-record fold stays clean and only the root check catches it.
        const row = db
          .prepare("SELECT payload, prev_hash, ts FROM entries WHERE seq = 5")
          .get() as { payload: string; prev_hash: string; ts: string }
        const payload = JSON.parse(row.payload) as Record<string, unknown>
        payload.root = "forged-root"
        const hash = recordHash(row.prev_hash, row.ts, payload)
        db.prepare("UPDATE entries SET payload = ?, hash = ? WHERE seq = 5").run(
          canonicalJson(payload),
          hash,
        )
        rechainTailFrom(db, 6, hash)
      },
      detail: /epoch root\/head mismatch/,
    },
  ]
  // Every mutation runs against both harnesses' family shape: the Claude
  // Code rows chain and anchor identically (harness `claude-code`), so the
  // characterized verdicts must hold there too.
  for (const harness of ["opencode", "claude-code"]) {
    for (const m of mutations) {
      const { opened, dir } = buildHonestDb(harness)
      try {
        tamperRaw(opened.path, m.mutate)
        const report = await verifyJournalChain({ store: opened.store, sinks: [] })
        assert.equal(report.ok, false, m.name)
        const shared = report.families.find((f) => f.source === `${harness}/shared`)!
        assert.equal(shared.verdict.status, "broken", m.name)
        assert.match((shared.verdict as { detail: string }).detail, m.detail)
      } finally {
        closeDatabase(opened)
        rmSync(dir, { recursive: true, force: true })
      }
    }
  }
})

test("an epoch-0-only family folds broken on a re-signed stale root", async () => {
  // A family whose only committed epoch is epoch 0: a genuine chain start is
  // root-verified, so an honestly re-signed commit row carrying a stale
  // declared root cannot masquerade as a trust-root window.
  const dir = mkdtempSync(join(tmpdir(), "turnstile-tamper-matrix-"))
  const opened = openDatabase(join(dir, "turnstile.db"))
  try {
    const seed = chainSeeder(opened.store, "opencode", "shared")
    seed.append({ type: "gate", sessionID: "p1", result: "PASS", n: 0 })
    seed.append({ type: "gate", sessionID: "p1", result: "PASS", n: 1 })
    seed.closeEpoch()
    tamperRaw(opened.path, (db) => {
      const row = db
        .prepare("SELECT payload, prev_hash, ts FROM entries WHERE type = 'chain-epoch'")
        .get() as { payload: string; prev_hash: string; ts: string }
      const payload = JSON.parse(row.payload) as Record<string, unknown>
      payload.root = "forged-root"
      const hash = recordHash(row.prev_hash, row.ts, payload)
      db.prepare("UPDATE entries SET payload = ?, hash = ? WHERE type = 'chain-epoch'").run(
        canonicalJson(payload),
        hash,
      )
    })
    const report = await verifyJournalChain({ store: opened.store, sinks: [] })
    assert.equal(report.ok, false)
    const shared = report.families.find((f) => f.source === "opencode/shared")!
    assert.match((shared.verdict as { detail: string }).detail, /epoch root\/head mismatch/)
  } finally {
    closeDatabase(opened)
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a plugin anchor sink participates in verification and can fail it", async () => {
  const { opened, dir, refs } = buildHonestDb()
  try {
    const mod = join(dir, "negative-control-sink.mjs")
    writeFileSync(mod, NEGATIVE_CONTROL_SINK_MJS)
    const { sinks, warnings } = await resolveAnchorSinks(
      [{ plugin: pathToFileURL(mod).href, options: {} }],
      { store: stubStore(), harness: "opencode", projectDir: dir },
    )
    assert.deepEqual(warnings, [])
    assert.equal(sinks.length, 1)
    const sink = sinks[0]!
    // Before the plugin publishes anything, its mismatch verdict fails the
    // full verify — the extension point participates in verification.
    const before = await verifyJournalChain({ store: opened.store, sinks: [sink] })
    assert.equal(before.ok, false)
    const errors = await publishRefs([sink], before.refs)
    assert.deepEqual(errors, [])
    const after = await verifyJournalChain({ store: opened.store, sinks: [sink] })
    assert.equal(after.ok, true, "the plugin vouches for the refs it published")
    const { weakest } = await verifyAnchors([sink], [{ ...refs[0]!, head: "f".repeat(64) }])
    assert.equal(weakest[0]!.domain, null, "a mismatched head is unanchored")
  } finally {
    closeDatabase(opened)
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a mismatched plugin sink fails the real prov --verify CLI", () => {
  const dir = buildHonestFileJournal()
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
    assert.match(r.stdout, /unanchored: opencode\/shared#\d+: head not published by this sink/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
