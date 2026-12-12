/**
 * @fileoverview Tests for the scoped `turnstile prov --verify --session <id>`
 * surface (scripts/prov.mjs), driven by spawning the script the same way
 * bin/cli.mjs does. Journals are seeded through the real src/ storage port
 * (chainSeeder over openDatabase), so the test cross-checks the CLI-side
 * fold mirror in scripts/chain-read.mjs against the src/ logic:
 *
 *  - intact chained families with matching anchors exit 0 and report
 *    per-row inclusion facts (row hash, epoch, merkleOk, anchored status,
 *    weakest vouching domain) in both JSON and human form;
 *  - a mutated prov:* row exits 1, localized to the row and its epoch;
 *  - an anchored ref whose root differs from the journal's epoch commit
 *    yields anchored: false and merkleOk: false for that epoch's rows;
 *  - open-window prov rows report epoch: null with a reason and never flip
 *    the exit code;
 *  - usage errors (--session without --verify, --session plus a positional,
 *    a malformed session id, a missing value, an unknown flag) exit 2.
 *
 * All fixtures live in a temp home under the OS temp dir, never the real
 * turnstile home, and the script is read-only.
 */

import { test } from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { rmSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { DatabaseSync } from "node:sqlite"

import { closeDatabase, openDatabase } from "../../src/journal/db.ts"
import { chainSeeder, tmpDir } from "../support/helpers.ts"
import type { AnchorRef } from "../../src/util/types.ts"

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..")
const provScript = join(repoRoot, "scripts", "prov.mjs")

/** A journaled entry; fields are deliberately loose (typed `any`). */
type Entry = Record<string, any>

/** An epoch ref as the seeder publishes it (composite source label). */
type Ref = AnchorRef

/**
 * Creates a fresh temp turnstile home, returned so the test can remove it.
 * @returns The temp home directory.
 */
function metricsDir(): string {
  return tmpDir("turnstile-prov-scoped-test-")
}

/**
 * Runs prov.mjs against a temp turnstile home.
 * @param dir The temp home directory.
 * @param args Arguments after the subcommand.
 * @returns The spawn result with stdout coerced to string.
 */
function runProv(dir: string, args: string[] = []) {
  return spawnSync(process.execPath, [provScript, ...args], {
    env: {
      ...process.env,
      TURNSTILE_HOME: dir,
    },
    encoding: "utf8",
  })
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
 * Seeds one chained family through the storage port: prov data rows plus a
 * `chain-epoch` commit per requested epoch, all hashed through the real
 * src/ recordHash.
 * @param dir The temp home directory.
 * @param family The family key ("shared" or the session's own family).
 * @param counts The number of prov data rows before each epoch commit.
 * @param text The prompt text stamped into each prov:stated row.
 * @returns The epoch refs the commits carry, in epoch order.
 */
function seedProvFamily(dir: string, family: string, counts: number[], text: string): Ref[] {
  const opened = openDatabase(join(dir, "turnstile.db"))
  try {
    const seed = chainSeeder(opened.store, "opencode", family)
    const refs: Ref[] = []
    for (let epoch = 0; epoch < counts.length; epoch++) {
      for (let i = 0; i < counts[epoch]!; i++) {
        seed.append({ type: "prov:stated", sessionID: "ses1", text })
      }
      refs.push(seed.closeEpoch())
    }
    return refs
  } finally {
    closeDatabase(opened)
  }
}

/**
 * Seeds the shared family and the ses1 family with one prov epoch each.
 * @param dir The temp home directory.
 * @returns The refs per family, keyed by family.
 */
function seedProvEpochs(dir: string): { shared: Ref[]; ses1: Ref[] } {
  return {
    shared: seedProvFamily(dir, "shared", [2], "shared prompt"),
    ses1: seedProvFamily(dir, "ses1", [2], "session prompt"),
  }
}

/**
 * Appends one prov row to a family without closing its epoch window: the
 * open-window fixture (a row the next commit has not covered yet).
 * @param dir The temp home directory.
 * @param family The family key to append to.
 * @param text The prompt text stamped into the row.
 */
function seedOpenProvRow(dir: string, family: string, text: string): void {
  const opened = openDatabase(join(dir, "turnstile.db"))
  try {
    const seed = chainSeeder(opened.store, "opencode", family)
    seed.append({ type: "prov:stated", sessionID: "ses1", text })
  } finally {
    closeDatabase(opened)
  }
}

/**
 * Records one session-state anchor row for an epoch ref through the port.
 * @param dir The temp home directory.
 * @param ref The epoch ref to anchor (its composite source is used).
 * @param root Overrides the anchored root (for the root-mismatch fixture).
 */
function anchorRef(dir: string, ref: Ref, root = ref.root): void {
  const opened = openDatabase(join(dir, "turnstile.db"))
  try {
    opened.store.recordAnchor({
      harness: "opencode",
      source: ref.source,
      epoch: ref.epoch,
      sink: "session-state",
      root,
      head: ref.head,
      ts: ref.ts,
    })
  } finally {
    closeDatabase(opened)
  }
}

/**
 * Anchors every seeded ref of both families with their honest roots.
 * @param dir The temp home directory.
 * @param refs The refs per family, keyed by family.
 */
function seedAnchorsAll(dir: string, refs: { shared: Ref[]; ses1: Ref[] }): void {
  for (const list of Object.values(refs)) {
    for (const ref of list) anchorRef(dir, ref)
  }
}

/**
 * Rewrites one family row's payload through a second raw connection (the
 * port cannot produce a tampered payload). The rewritten payload stays
 * valid JSON, so the fold rejects it as a hash mismatch, not a corrupt
 * payload.
 * @param dir The temp home directory.
 * @param family The family key.
 * @param seq The row's sequence number.
 * @param mutate The payload mutation.
 */
function tamperPayload(
  dir: string,
  family: string,
  seq: number,
  mutate: (payload: Entry) => Entry,
): void {
  const db = new DatabaseSync(join(dir, "turnstile.db"))
  try {
    const row = db
      .prepare("SELECT payload FROM entries WHERE harness = ? AND family = ? AND seq = ?")
      .get("opencode", family, seq) as { payload: string }
    const mutated = mutate(JSON.parse(row.payload) as Entry)
    db.prepare("UPDATE entries SET payload = ? WHERE harness = ? AND family = ? AND seq = ?").run(
      JSON.stringify(mutated),
      "opencode",
      family,
      seq,
    )
  } finally {
    db.close()
  }
}

test("scoped verify reports per-row inclusion facts and exits 0", () => {
  const dir = metricsDir()
  try {
    const refs = seedProvEpochs(dir)
    seedAnchorsAll(dir, refs)
    const r = runProv(dir, ["--verify", "--session", "ses1", "--json"])
    assert.equal(code(r), 0, `stderr: ${r.stderr}`)
    const j = JSON.parse(r.stdout).data
    assert.equal(j.session, "ses1")
    assert.equal(j.chain.status, "ok")
    assert.equal(j.broken, null)
    assert.equal(j.rows.length, 4)
    const sesRow = j.rows.find((x: Entry) => x.source === "opencode/ses1")
    assert.equal(sesRow.type, "prov:stated")
    assert.equal(sesRow.epoch, 0)
    assert.equal(sesRow.epochRoot, refs.ses1[0]!.root)
    assert.ok(Array.isArray(sesRow.merklePath) && sesRow.merklePath.length > 0)
    assert.equal(sesRow.merkleOk, true)
    assert.equal(sesRow.anchored, true)
    assert.equal(sesRow.weakestDomain, "host")
    assert.deepEqual(sesRow.sinks, ["session-state"])
    assert.equal(sesRow.reason, null)
    const epoch = j.epochs.find((e: Entry) => e.source === "opencode/ses1")
    assert.equal(epoch.anchored, true)
    assert.equal(epoch.weakestDomain, "host")
    assert.equal(epoch.count, 2)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("scoped verify human output renders the same facts", () => {
  const dir = metricsDir()
  try {
    const refs = seedProvEpochs(dir)
    seedAnchorsAll(dir, refs)
    const r = runProv(dir, ["--verify", "--session", "ses1"])
    assert.equal(code(r), 0, `stderr: ${r.stderr}`)
    assert.match(r.stdout, /chain ok \(6 rows, 2 epochs\) · anchored by host \[session-state\]/)
    assert.match(
      r.stdout,
      /stated {2}session prompt {2}row=[0-9a-f]{8} epoch=0 merkle=ok anchored=host/,
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a mutated prov row is localized to row and epoch", () => {
  const dir = metricsDir()
  try {
    const refs = seedProvEpochs(dir)
    seedAnchorsAll(dir, refs)
    tamperPayload(dir, "ses1", 1, (payload) => ({ ...payload, text: "forged" }))
    const r = runProv(dir, ["--verify", "--session", "ses1", "--json"])
    assert.equal(code(r), 1)
    const j = JSON.parse(r.stdout).data
    assert.equal(j.chain.status, "broken")
    assert.equal(j.broken.prov.type, "prov:stated")
    assert.equal(j.broken.prov.index, 1)
    assert.match(String(j.broken.prov.epoch), /^\d+$/)
    assert.equal(j.broken.prov.committed, false)
    // The committed count is never the -1 sentinel: an epoch the fold
    // summarized reports its count, one it did not reach reports null.
    assert.ok(j.epochs.every((e: Entry) => e.count === null || typeof e.count === "number"))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a mutated prov row is localized in human output too", () => {
  const dir = metricsDir()
  try {
    const refs = seedProvEpochs(dir)
    seedAnchorsAll(dir, refs)
    tamperPayload(dir, "ses1", 1, (payload) => ({ ...payload, text: "forged" }))
    const r = runProv(dir, ["--verify", "--session", "ses1"])
    assert.equal(code(r), 1)
    assert.match(r.stdout, /chain broken at opencode\/ses1:1: hash mismatch/)
    assert.match(r.stdout, /mutated prov row: prov:stated at ses1:1 \(epoch \d+\)/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("an anchored ref whose root differs from the commit yields merkleOk false", () => {
  const dir = metricsDir()
  try {
    const refs = seedProvEpochs(dir)
    // Anchor ses1#0 against a forged root: the sink verdict is a mismatch,
    // so the epoch is unanchored and the anchored ref's root disagrees with
    // the journal's commit — merkleOk must be false, not vacuously true.
    anchorRef(dir, refs.shared[0]!)
    anchorRef(dir, refs.ses1[0]!, "forged-root")
    const r = runProv(dir, ["--verify", "--session", "ses1", "--json"])
    assert.equal(code(r), 1)
    const j = JSON.parse(r.stdout).data
    const sesRow = j.rows.find((x: Entry) => x.source === "opencode/ses1")
    assert.equal(sesRow.anchored, false)
    assert.equal(sesRow.merkleOk, false)
    assert.equal(sesRow.weakestDomain, null)
    const sharedRow = j.rows.find((x: Entry) => x.source === "opencode/shared")
    assert.equal(sharedRow.anchored, true)
    assert.equal(sharedRow.merkleOk, true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("open-window prov rows report unanchored without flipping the exit code", () => {
  const dir = metricsDir()
  try {
    const refs = seedProvFamily(dir, "shared", [1], "committed prompt")
    anchorRef(dir, refs[0]!)
    // One trailing prov row after no commit at all: an open window.
    seedOpenProvRow(dir, "ses1", "trailing prompt")
    const r = runProv(dir, ["--verify", "--session", "ses1", "--json"])
    assert.equal(code(r), 0, `stderr: ${r.stderr}`)
    const j = JSON.parse(r.stdout).data
    assert.equal(j.rows.length, 2)
    const open = j.rows.find((x: Entry) => x.source === "opencode/ses1")!
    assert.equal(open.epoch, null)
    assert.equal(open.epochRoot, null)
    assert.equal(open.merklePath, null)
    assert.equal(open.merkleOk, null)
    assert.equal(open.anchored, false)
    assert.equal(open.reason, "open epoch window (not yet committed)")
    assert.equal(j.rows.find((x: Entry) => x.source === "opencode/shared")!.merkleOk, true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("open-window prov rows render the open-window line in human output", () => {
  const dir = metricsDir()
  try {
    const refs = seedProvFamily(dir, "shared", [1], "committed prompt")
    anchorRef(dir, refs[0]!)
    seedOpenProvRow(dir, "ses1", "trailing prompt")
    const r = runProv(dir, ["--verify", "--session", "ses1"])
    assert.equal(code(r), 0)
    assert.match(
      r.stdout,
      /stated {2}trailing prompt {2}row=[0-9a-f]{8} epoch=open anchored=no \(not yet committed\)/,
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("pruned-window rows report null proofs and the committed epoch count", () => {
  const dir = metricsDir()
  try {
    // Two rows the retention cut will drop, then five more data rows and
    // the commit (the port chains every appended row into the open window,
    // so the dropped rows are part of epoch 0 when it commits), then a
    // complete second epoch.
    const opened = openDatabase(join(dir, "turnstile.db"))
    let boundaryCursor = ""
    const refs: Ref[] = []
    try {
      const seed = chainSeeder(opened.store, "opencode", "ses1")
      const prov = (text: string): Entry => ({ type: "prov:stated", sessionID: "ses1", text })
      seed.append(prov("dropped prompt x"))
      boundaryCursor = seed.append(prov("dropped prompt y")).cursor
      for (const text of ["pruned prompt a", "pruned prompt b", "surviving prompt c"]) {
        seed.append(prov(text))
      }
      seed.append(prov("surviving prompt d"))
      seed.append(prov("surviving prompt e"))
      refs.push(seed.closeEpoch())
      seed.append(prov("later prompt f"))
      seed.append(prov("later prompt g"))
      refs.push(seed.closeEpoch())
      // The retention-style cut: drop the prefix through the boundary row
      // and stamp the oldest survivor, whose stored prevHash still names
      // the deleted predecessor (the fold waives continuity there).
      opened.store.withImmediateWrite((tx) => {
        tx.deleteEntriesThrough("opencode", "ses1", boundaryCursor)
        tx.stampTrustRoot("opencode", "ses1")
      })
    } finally {
      closeDatabase(opened)
    }
    anchorRef(dir, refs[0]!)
    anchorRef(dir, refs[1]!)
    const r = runProv(dir, ["--verify", "--session", "ses1", "--json"])
    assert.equal(code(r), 0, `stderr: ${r.stderr}`)
    const j = JSON.parse(r.stdout).data
    assert.equal(j.chain.status, "ok")
    assert.equal(j.rows.length, 7)
    const pruned = j.rows.filter((x: Entry) => x.epoch === 0)
    assert.equal(pruned.length, 5)
    for (const row of pruned) {
      assert.equal(row.epoch, 0)
      assert.equal(row.epochRoot, null)
      assert.equal(row.merklePath, null)
      assert.equal(row.merkleOk, null)
      assert.equal(row.anchored, true)
      assert.equal(row.reason, "epoch window incomplete (earlier rows pruned)")
    }
    for (const row of j.rows.filter((x: Entry) => x.epoch === 1)) {
      assert.equal(row.merkleOk, true)
      assert.equal(row.reason, null)
    }
    assert.equal(j.epochs.length, 2)
    // The committed count is the commit's declared count, not the surviving
    // leaf list: epoch 0 committed 7 rows, of which the cut kept 5.
    assert.equal(j.epochs[0].count, 7)
    assert.equal(j.epochs[1].count, 2)
    assert.equal(j.epochs[0].anchored, true)
    const human = runProv(dir, ["--verify", "--session", "ses1"])
    assert.equal(code(human), 0)
    assert.match(
      human.stdout,
      /stated {2}pruned prompt a {2}row=[0-9a-f]{8} epoch=0 merkle=pruned anchored=host \(earlier rows pruned\)/,
    )
    assert.match(
      human.stdout,
      /stated {2}later prompt g {2}row=[0-9a-f]{8} epoch=1 merkle=ok anchored=host/,
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("scoped verify exits 0 with empty rows for an unknown session", () => {
  const dir = metricsDir()
  try {
    const r = runProv(dir, ["--verify", "--session", "sesX", "--json"])
    assert.equal(code(r), 0, `stderr: ${r.stderr}`)
    const j = JSON.parse(r.stdout).data
    assert.equal(j.session, "sesX")
    assert.deepEqual(j.rows, [])
    assert.equal(j.chain.status, "ok")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("scoped verify rejects usage errors with exit 2", () => {
  const dir = metricsDir()
  try {
    const cases: [string[], RegExp][] = [
      [["--session", "ses1"], /--session requires --verify/],
      [["ses1", "--verify", "--session", "ses1"], /--session cannot be combined with a positional/],
      [["--verify", "--session", "ses1", "--wat"], /unknown argument "--wat"/],
      [["--verify", "--session"], /--session requires a session id value/],
      [["--verify", "--session", "../../foo"], /malformed session id/],
    ]
    for (const [args, pattern] of cases) {
      const r = runProv(dir, args)
      assert.equal(code(r), 2, `args: ${args.join(" ")}`)
      assert.match(r.stderr, pattern)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
