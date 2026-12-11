/**
 * @fileoverview Tests for the `turnstile prov --verify` surface
 * (scripts/prov.mjs), driven by spawning the script the same way
 * bin/cli.mjs does. Journals are seeded through the real src/ storage port
 * (chainSeeder over openDatabase), so the test cross-checks the CLI-side
 * fold mirror in scripts/chain-read.mjs against the src/ logic:
 *
 *  - an intact chained family with a matching anchor store exits 0 and
 *    reports the row/epoch counts and the weakest vouching domain;
 *  - a tampered row payload exits 1 with the first broken link;
 *  - an intact chain with unanchored epoch refs exits 1;
 *  - a family pruned within retained history with a stale anchored epoch
 *    exits 1 with the absent-epoch detail;
 *  - an anchored epoch whose root matches no retained ref exits 1 with
 *    the root-mismatch detail;
 *  - an empty home exits 0 (vacuously ok);
 *  - `--json` emits the verify report as one envelope document (ok, broken,
 *    and unanchored arms);
 *  - usage errors (unknown flag) exit 2.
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
  return tmpDir("turnstile-prov-verify-test-")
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
 * Seeds the home's shared family through the storage port: one gate data
 * row per count plus a `chain-epoch` commit per requested epoch, all
 * hashed through the real src/ recordHash.
 * @param dir The temp home directory.
 * @param counts The number of data rows before each epoch commit.
 * @returns The epoch refs the commits carry, in epoch order.
 */
function seedChainedEpochs(dir: string, counts: number[]): Ref[] {
  const opened = openDatabase(join(dir, "turnstile.db"))
  try {
    const seed = chainSeeder(opened.store, "opencode", "shared")
    const refs: Ref[] = []
    for (let epoch = 0; epoch < counts.length; epoch++) {
      for (let i = 0; i < counts[epoch]!; i++) {
        seed.append({ type: "gate", sessionID: "ses1", result: "PASS", tests: i })
      }
      refs.push(seed.closeEpoch())
    }
    return refs
  } finally {
    closeDatabase(opened)
  }
}

/**
 * Seeds a chained shared family with a single epoch.
 * @param dir The temp home directory.
 * @param count The number of data rows before the epoch commit.
 * @returns The epoch ref the commit carries.
 */
function seedChainedJournal(dir: string, count: number): Ref {
  return seedChainedEpochs(dir, [count])[0]!
}

/**
 * Records one session-state anchor row for an epoch ref through the port.
 * @param dir The temp home directory.
 * @param ref The epoch ref to anchor.
 * @param root Overrides the anchored root (for the reforged fixture).
 * @param sink The sink the anchor row belongs to (the anchors table holds
 *     every sink's rows; the session-state sink reads only its own).
 */
function anchorRef(dir: string, ref: Ref, root = ref.root, sink = "session-state"): void {
  const opened = openDatabase(join(dir, "turnstile.db"))
  try {
    opened.store.recordAnchor({
      harness: "opencode",
      source: ref.source,
      epoch: ref.epoch,
      sink,
      root,
      head: ref.head,
      ts: ref.ts,
    })
  } finally {
    closeDatabase(opened)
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

/**
 * Deletes a family's rows from a sequence number up (the raw-database
 * analog of truncating a journal file within retained history).
 * @param dir The temp home directory.
 * @param family The family key.
 * @param fromSeq The first sequence number to delete.
 */
function deleteRowsFromSeq(dir: string, family: string, fromSeq: number): void {
  const db = new DatabaseSync(join(dir, "turnstile.db"))
  try {
    db.prepare("DELETE FROM entries WHERE harness = ? AND family = ? AND seq >= ?").run(
      "opencode",
      family,
      fromSeq,
    )
  } finally {
    db.close()
  }
}

test("prov --verify exits 0 on an intact anchored chain", () => {
  const dir = metricsDir()
  try {
    const ref = seedChainedJournal(dir, 1)
    anchorRef(dir, ref)
    const r = runProv(dir, ["--verify"])
    assert.equal(code(r), 0, `stderr: ${r.stderr}`)
    assert.match(r.stdout, /chain ok \(2 rows, 1 epochs\) · anchored by host \[session-state\]/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("prov --verify exits 1 with the first broken link on a tampered journal", () => {
  const dir = metricsDir()
  try {
    seedChainedJournal(dir, 2)
    tamperPayload(dir, "shared", 1, (payload) => ({ ...payload, type: "edited" }))
    const r = runProv(dir, ["--verify"])
    assert.equal(code(r), 1)
    assert.match(r.stdout, /chain broken at opencode\/shared:1: hash mismatch/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("prov --verify exits 1 when epoch refs are unanchored", () => {
  const dir = metricsDir()
  try {
    seedChainedJournal(dir, 1)
    const r = runProv(dir, ["--verify"])
    assert.equal(code(r), 1)
    assert.match(r.stdout, /unanchored: opencode\/shared#0: opencode\/shared#0 not anchored/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("prov --verify exits 1 when an anchored epoch is absent from the journal", () => {
  const dir = metricsDir()
  try {
    const refs = seedChainedEpochs(dir, [1, 1])
    anchorRef(dir, refs[0]!)
    anchorRef(dir, refs[1]!)
    // Hand-truncate within retained history: drop epoch 1's rows (its data
    // row at seq 3 and its commit at seq 4). The retained fold still
    // vouches for epoch 0, so the chain is ok and the stale anchored epoch
    // is reported as absent instead.
    deleteRowsFromSeq(dir, "shared", 3)
    const r = runProv(dir, ["--verify"])
    assert.equal(code(r), 1)
    assert.match(r.stdout, /^anchored epoch opencode\/shared#1 absent from journal$/m)
    assert.doesNotMatch(r.stdout, /chain broken|unanchored:/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("prov --verify exits 1 when an anchored epoch root matches no retained ref", () => {
  const dir = metricsDir()
  try {
    const ref = seedChainedJournal(dir, 1)
    anchorRef(dir, ref)
    // A second anchor row for the same epoch under a foreign root: the
    // session-state sink verifies against its own row (ok), while the
    // absent-anchored scan reads every sink's rows and sees the forged
    // root matching no retained ref. (The anchors table's primary key
    // keeps one row per (harness, source, epoch, sink), so the file
    // world's duplicate line becomes a second sink's row.)
    anchorRef(dir, ref, "forged-root", "git-note")
    const r = runProv(dir, ["--verify"])
    assert.equal(code(r), 1)
    assert.match(
      r.stdout,
      /^anchored epoch opencode\/shared#0 root mismatch \(reforged commit\?\)$/m,
    )
    assert.doesNotMatch(r.stdout, /chain broken|unanchored:/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("prov --verify exits 0 vacuously on an empty metrics directory", () => {
  const dir = metricsDir()
  try {
    const r = runProv(dir, ["--verify"])
    assert.equal(code(r), 0)
    assert.match(r.stdout, /chain ok \(0 rows, 0 epochs\) · nothing to anchor/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("prov --verify --json emits the verify envelope on an intact anchored chain", () => {
  const dir = metricsDir()
  try {
    const ref = seedChainedJournal(dir, 1)
    anchorRef(dir, ref)
    const r = runProv(dir, ["--verify", "--json"])
    assert.equal(code(r), 0, `stderr: ${r.stderr}`)
    const doc = JSON.parse(r.stdout)
    assert.equal(doc.schema, 1)
    assert.equal(doc.command, "prov")
    assert.equal(doc.data.chain.status, "ok")
    assert.equal(doc.data.chain.rows, 2)
    assert.equal(doc.data.chain.epochs, 1)
    assert.equal(doc.data.broken, null)
    assert.deepEqual(doc.data.unanchored, [])
    assert.deepEqual(doc.data.absentAnchored, [])
    assert.equal(doc.data.anchoredBy.domains, "host")
    assert.deepEqual(doc.data.anchoredBy.sinks, ["session-state"])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("prov --verify --json emits a broken chain envelope and exits 1", () => {
  const dir = metricsDir()
  try {
    seedChainedJournal(dir, 2)
    tamperPayload(dir, "shared", 1, (payload) => ({ ...payload, type: "edited" }))
    const r = runProv(dir, ["--verify", "--json"])
    assert.equal(code(r), 1)
    const doc = JSON.parse(r.stdout)
    assert.equal(doc.data.chain.status, "broken")
    assert.match(doc.data.broken.detail, /hash mismatch/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("prov --verify --json reports unanchored refs and exits 1", () => {
  const dir = metricsDir()
  try {
    seedChainedJournal(dir, 1)
    const r = runProv(dir, ["--verify", "--json"])
    assert.equal(code(r), 1)
    const doc = JSON.parse(r.stdout)
    assert.equal(doc.data.chain.status, "ok")
    assert.equal(doc.data.unanchored.length, 1)
    assert.equal(doc.data.unanchored[0].ref, "opencode/shared#0")
    assert.equal(typeof doc.data.unanchored[0].detail, "string")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("prov --verify rejects unknown flags with exit 2", () => {
  const dir = metricsDir()
  try {
    const r = runProv(dir, ["--verify", "--wat"])
    assert.equal(code(r), 2)
    assert.match(r.stderr, /unknown argument "--wat"/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("prov --verify rejects a sessionID combination with exit 2", () => {
  const dir = metricsDir()
  try {
    const r = runProv(dir, ["ses1", "--verify"])
    assert.equal(code(r), 2)
    assert.match(r.stderr, /--verify checks every session/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
