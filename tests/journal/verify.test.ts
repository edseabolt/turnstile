/**
 * @fileoverview Full-chain verify tests: `verifyJournalChain` driven over
 * the journal database through the storage port, covering the ok fold across
 * families and harnesses (composite source labels), the trust-root rule
 * (stamped first row, genuine chain start, unstamped truncation detected),
 * payload/hash/seq tamper detection, the absent-anchored-ref branches, and
 * the session-end wiring (verifyOnSessionEnd on/off) with the fail-open
 * anchor publish.
 */

import { test } from "node:test"
import assert from "node:assert/strict"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { pathToFileURL } from "node:url"
import { DatabaseSync } from "node:sqlite"

import { canonicalJson, recordHash } from "../../src/journal/chain.ts"
import { closeDatabase, openDatabase } from "../../src/journal/db.ts"
import type { OpenedDatabase } from "../../src/journal/db.ts"
import { sessionStateSink } from "../../src/journal/anchor.ts"
import { createHooksCore, type TurnstileContext } from "../../src/hooks/hooks-core.ts"
import { createEventHandlers } from "../../src/hooks/event-stream-handlers.ts"
import { verifyJournalChain } from "../../src/journal/verify.ts"
import type { AnchorRef, AnchorSink, TurnstileConfig } from "../../src/util/types.ts"
import {
  callSession,
  chainSeeder,
  isolatedEnv,
  journalEntries,
  makeFakeHost,
  tmpDir,
  waitUntil,
} from "../support/helpers.ts"
import { turnstile } from "../../opencode/turnstile.ts"

/** Fixed timestamp for every seeded row: the fold re-derives hashes from
 *  the stored ts, so a constant keeps the seed math simple. */
const TS = "2026-01-01T00:00:00.000Z"

/** A 64-char hash standing in for out-of-database provenance. */
const FOREIGN_HASH = "f".repeat(64)

/** Builds the plugin setup bound to a fake host with injected config.
 *  @param host The fake host.
 *  @param opts The turnstile options.
 *  @returns The setup function. */
function turnstileSetup(
  host: Parameters<typeof turnstile>[0],
  opts: Parameters<typeof turnstile>[1],
) {
  return turnstile(host, opts)
}

/** A recording anchor sink that vouches for nothing (or records publishes
 *  when `fail` is false); verify always reports missing.
 *  @param fail Whether publish throws.
 *  @returns The sink plus its recorded refs. */
function recordingSink(fail = false): { sink: AnchorSink; refs: AnchorRef[] } {
  const refs: AnchorRef[] = []
  return {
    refs,
    sink: {
      id: "test-sink",
      trustDomain: "host",
      publish(r: AnchorRef): void {
        if (fail) throw new Error("sink down")
        refs.push(r)
      },
      verify() {
        return { status: "missing" as const, detail: "absent" }
      },
    },
  }
}

/** Builds a hooks-core context with tamper evidence configured.
 *  @param tamper The tamperEvidence override.
 *  @param extra Additional config overrides (e.g. sessionSummary).
 *  @returns The context and its turnstile home. */
function coreWith(
  tamper: Partial<TurnstileConfig["tamperEvidence"]>,
  extra: Partial<TurnstileConfig> = {},
): { ctx: TurnstileContext; home: string } {
  const home = tmpDir()
  const ctx = createHooksCore({
    env: isolatedEnv(home),
    config: {
      home,
      alwaysEnforce: true,
      ...extra,
      tamperEvidence: {
        enabled: true,
        anchor: "session-state",
        epochEntries: 2,
        verifyOnSessionEnd: false,
        ...tamper,
      },
    },
  })
  return { ctx, home }
}

/** Opens a throwaway journal database.
 *  @returns The opened database and its temp dir. */
function openTmpDb(): { opened: OpenedDatabase; dir: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "turnstile-verify-test-"))
  return { opened: openDatabase(path.join(dir, "turnstile.db")), dir }
}

/** Cleans up one test's opened database and temp dir. */
function cleanupDb(opened: OpenedDatabase, dir: string): void {
  closeDatabase(opened)
  fs.rmSync(dir, { recursive: true, force: true })
}

/**
 * Runs one raw mutation against the database file from a second connection
 * (tampering is exactly what the port cannot do).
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

test("verify folds ok across families and harnesses with composite source labels", async () => {
  const { opened, dir } = openTmpDb()
  try {
    const shared = chainSeeder(opened.store, "opencode", "shared", 2)
    shared.append({ type: "a" })
    shared.append({ type: "b" })
    const p1 = chainSeeder(opened.store, "opencode", "p1", 1)
    p1.append({ type: "c", sessionID: "p1" })
    const cc = chainSeeder(opened.store, "claude-code", "shared", 1)
    cc.append({ type: "d" })
    // Anchor every committed ref through the port (the session-state leg)
    // so the fold's refs verify against their own harness's sink.
    for (const ref of [...shared.refs, ...p1.refs, ...cc.refs]) {
      opened.store.recordAnchor({
        harness: ref.source.split("/")[0]!,
        source: ref.source,
        epoch: ref.epoch,
        sink: "session-state",
        root: ref.root,
        head: ref.head,
        ts: ref.ts,
      })
    }
    const sinks = ["opencode", "claude-code"].map((harness) =>
      sessionStateSink({ store: opened.store, harness, projectDir: dir }),
    )
    const report = await verifyJournalChain({ store: opened.store, sinks })
    // listFamilies orders by (harness, family): the same family name under
    // two harnesses yields two distinct composite labels.
    assert.deepEqual(
      report.families.map((f) => f.source),
      ["claude-code/shared", "opencode/p1", "opencode/shared"],
    )
    assert.ok(report.families.every((f) => f.verdict.status === "ok"))
    assert.deepEqual(
      report.refs.map((r) => `${r.source}#${r.epoch}`),
      ["claude-code/shared#0", "opencode/p1#0", "opencode/shared#0"],
    )
    assert.equal(report.ok, true)
  } finally {
    cleanupDb(opened, dir)
  }
})

test("verify over an empty database folds vacuously ok", async () => {
  const { opened, dir } = openTmpDb()
  try {
    const report = await verifyJournalChain({ store: opened.store, sinks: [] })
    assert.equal(report.ok, true)
    assert.deepEqual(report.families, [])
    assert.deepEqual(report.refs, [])
  } finally {
    cleanupDb(opened, dir)
  }
})

test("a corrupt payload row folds its family broken without aborting the verify", async () => {
  const { opened, dir } = openTmpDb()
  try {
    const seed = chainSeeder(opened.store, "opencode", "shared")
    seed.append({ type: "a" })
    seed.append({ type: "b" })
    // A raw-database write left a payload that is not JSON: the family folds
    // broken at that row (row-level fail-open, matching the file fold)
    // instead of the parse error aborting the whole verify call.
    tamperRaw(opened.path, (db) => {
      db.prepare("UPDATE entries SET payload = 'not json' WHERE seq = 2").run()
    })
    const report = await verifyJournalChain({ store: opened.store, sinks: [] })
    assert.equal(report.ok, false)
    const shared = report.families.find((f) => f.source === "opencode/shared")!
    assert.equal(shared.verdict.status, "broken")
    assert.match((shared.verdict as { detail: string }).detail, /corrupt payload JSON at seq 2/)
  } finally {
    cleanupDb(opened, dir)
  }
})

test("verify reports the first broken link of a tampered payload, hash, or seq", async () => {
  // Each mutation runs against a freshly seeded family: the first break is
  // the assertion, so a shared fixture would only ever report case one.
  const cases: Array<{ name: string; mutate: (db: DatabaseSync) => void; detail: RegExp }> = [
    {
      name: "payload",
      mutate: (db) =>
        db
          .prepare("UPDATE entries SET payload = ? WHERE seq = 1")
          .run(canonicalJson({ type: "edited", ts: TS })),
      detail: /hash mismatch/,
    },
    {
      name: "hash",
      mutate: (db) => db.prepare("UPDATE entries SET hash = ? WHERE seq = 2").run("e".repeat(64)),
      detail: /hash mismatch/,
    },
    {
      name: "seq",
      mutate: (db) => db.prepare("UPDATE entries SET seq = 9 WHERE seq = 2").run(),
      detail: /seq mismatch/,
    },
  ]
  for (const c of cases) {
    const { opened, dir } = openTmpDb()
    try {
      const seed = chainSeeder(opened.store, "opencode", "shared")
      seed.append({ type: "a" })
      seed.append({ type: "b" })
      seed.append({ type: "c" })
      tamperRaw(opened.path, c.mutate)
      const report = await verifyJournalChain({ store: opened.store, sinks: [] })
      assert.equal(report.ok, false, c.name)
      const shared = report.families.find((f) => f.source === "opencode/shared")!
      assert.equal(shared.verdict.status, "broken", c.name)
      assert.match((shared.verdict as { detail: string }).detail, c.detail)
    } finally {
      cleanupDb(opened, dir)
    }
  }
})

test("verify reports an epoch root mismatch on a re-signed epoch row", async () => {
  const { opened, dir } = openTmpDb()
  try {
    // Every complete epoch window is root-verified: a genuine chain start
    // (unstamped, empty prev_hash) is not a trust root, so a re-signed epoch
    // row carrying a stale declared root is caught by the root check. The
    // mutation targets epoch 1's commit row.
    const seed = chainSeeder(opened.store, "opencode", "shared", 1)
    seed.append({ type: "a" })
    seed.append({ type: "b" })
    seed.append({ type: "c" })
    tamperRaw(opened.path, (db) => {
      const rows = db
        .prepare(
          "SELECT payload, prev_hash, ts FROM entries WHERE type = 'chain-epoch' ORDER BY seq",
        )
        .all() as Array<{ payload: string; prev_hash: string; ts: string }>
      const row = rows
        .map((r) => ({ ...r, parsed: JSON.parse(r.payload) as Record<string, unknown> }))
        .find((r) => r.parsed.epoch === 1)!
      row.parsed.root = "forged-root"
      const next = canonicalJson(row.parsed)
      const hash = recordHash(row.prev_hash, row.ts, row.parsed)
      db.prepare(
        "UPDATE entries SET payload = ?, hash = ? WHERE prev_hash = ? AND type = 'chain-epoch'",
      ).run(next, hash, row.prev_hash)
    })
    const report = await verifyJournalChain({ store: opened.store, sinks: [] })
    assert.equal(report.ok, false)
    const shared = report.families.find((f) => f.source === "opencode/shared")!
    assert.match((shared.verdict as { detail: string }).detail, /epoch root\/head mismatch/)
  } finally {
    cleanupDb(opened, dir)
  }
})

test("a family start with a non-empty prevHash and no stamp folds broken", async () => {
  const { opened, dir } = openTmpDb()
  try {
    const seed = chainSeeder(opened.store, "opencode", "shared")
    seed.append({ type: "a" })
    const second = seed.append({ type: "b" })
    seed.append({ type: "c" })
    // Retention-style prefix delete without the trust-root stamp: the oldest
    // survivor still names the deleted predecessor, so the fold reports the
    // truncation instead of accepting a fresh genesis.
    opened.store.withImmediateWrite((tx) => {
      tx.deleteEntriesThrough("opencode", "shared", second.cursor)
    })
    const report = await verifyJournalChain({ store: opened.store, sinks: [] })
    assert.equal(report.ok, false)
    const shared = report.families.find((f) => f.source === "opencode/shared")!
    assert.match((shared.verdict as { detail: string }).detail, /prevHash mismatch/)
  } finally {
    cleanupDb(opened, dir)
  }
})

test("a hand-seeded trust_root first row folds as a trust root", async () => {
  const { opened, dir } = openTmpDb()
  try {
    // Migration-style boundary: the first converted row keeps its legacy
    // prevHash (out-of-database provenance) and carries the stamp.
    const seed = chainSeeder(opened.store, "opencode", "shared")
    seed.state.prevHash = FOREIGN_HASH
    seed.append({ type: "migrated" }, true)
    seed.append({ type: "after" })
    const ref = seed.closeEpoch()
    opened.store.recordAnchor({
      harness: "opencode",
      source: ref.source,
      epoch: ref.epoch,
      sink: "session-state",
      root: ref.root,
      head: ref.head,
      ts: ref.ts,
    })
    const report = await verifyJournalChain({
      store: opened.store,
      sinks: [sessionStateSink({ store: opened.store, harness: "opencode", projectDir: dir })],
    })
    assert.equal(report.ok, true)
    assert.deepEqual(report.refs, [ref])
    assert.equal(report.refs[0]!.source, "opencode/shared")
  } finally {
    cleanupDb(opened, dir)
  }
})

test("a hand-seeded trust_root survivor folds after a retention-style cut", async () => {
  const { opened, dir } = openTmpDb()
  try {
    const seed = chainSeeder(opened.store, "opencode", "shared")
    const first = seed.append({ type: "a" })
    seed.append({ type: "b" })
    const third = seed.append({ type: "c" })
    opened.store.withImmediateWrite((tx) => {
      tx.deleteEntriesThrough("opencode", "shared", first.cursor)
      tx.stampTrustRoot("opencode", "shared")
    })
    // The stamped survivor's stored prevHash still names the deleted
    // predecessor: the fold waives continuity there instead of re-chaining.
    const survivor = opened.store.readEntries({ harness: "opencode", family: "shared" })[0]!
    assert.equal(survivor.trustRoot, true)
    assert.equal(survivor.prevHash, first.hash)
    assert.equal(survivor.seq, third.seq - 1)
    const report = await verifyJournalChain({ store: opened.store, sinks: [] })
    assert.equal(report.ok, true)
  } finally {
    cleanupDb(opened, dir)
  }
})

test("absentAnchoredRefs reports mismatch and absence per composite source", async () => {
  const { opened, dir } = openTmpDb()
  try {
    const oc = chainSeeder(opened.store, "opencode", "shared", 1)
    oc.append({ type: "a" })
    const cc = chainSeeder(opened.store, "claude-code", "shared", 1)
    cc.append({ type: "b" })
    // The session-state leg, seeded through the port the way the sink
    // publishes: one anchored epoch re-forged under a foreign root, one
    // naming an epoch the journal never committed.
    opened.store.recordAnchor({
      harness: "opencode",
      source: "opencode/shared",
      epoch: 0,
      sink: "session-state",
      root: "forged-root",
      head: oc.refs[0]!.head,
      ts: TS,
    })
    opened.store.recordAnchor({
      harness: "claude-code",
      source: "claude-code/shared",
      epoch: 5,
      sink: "session-state",
      root: "r5",
      head: "h5",
      ts: TS,
    })
    const report = await verifyJournalChain({ store: opened.store, sinks: [] })
    assert.equal(report.ok, false)
    // The same family name under two harnesses never cross-matches: each
    // anchor is judged against its own composite source's retained epochs.
    assert.deepEqual(report.absentAnchored, [
      "anchored epoch claude-code/shared#5 absent from journal",
      "anchored epoch opencode/shared#0 root mismatch (reforged commit?)",
    ])
  } finally {
    cleanupDb(opened, dir)
  }
})

test("session idle fires the session-end anchor and publishes the pending ref", async () => {
  const { ctx } = coreWith({ epochEntries: 512, verifyOnSessionEnd: false })
  const { sink, refs } = recordingSink()
  ctx.journaler.bindAnchorSinks([sink])
  // One journaled row leaves a partial epoch; the session-end anchor closes
  // it and publishes the ref even with verifyOnSessionEnd off.
  ctx.journaler.journal({ type: "a" })
  const handlers = createEventHandlers(ctx)
  await handlers["session.idle"]!({ sessionID: "p1" })
  await waitUntil(() => refs.length > 0)
  assert.equal(refs.length, 1)
  assert.equal(refs[0]!.source, "opencode/shared")
})

test("a throwing sink at session end journals the publish error and never throws", async () => {
  const { ctx, home } = coreWith({ epochEntries: 1, verifyOnSessionEnd: true })
  ctx.journaler.bindAnchorSinks([recordingSink(true).sink])
  // The awaited session-end publish fails; the error is journaled
  // fail-open and the idle handler completes (the verify then reports the
  // ref unanchored, since nothing was published).
  ctx.journaler.journal({ type: "a" })
  const handlers = createEventHandlers(ctx)
  await handlers["session.idle"]!({ sessionID: "p1" })
  const errors = journalEntries(home).filter((r) => r.type === "error")
  assert.ok(errors.some((r) => String(r.error).startsWith("anchor-publish:")))
})

test("session-end verify reports unanchored refs on a clean journal", async () => {
  const { ctx, home } = coreWith({ epochEntries: 1, verifyOnSessionEnd: true })
  // The bound sink vouches for nothing: the committed epoch's ref stays
  // unanchored while the chain itself folds ok.
  ctx.anchorSinks = [recordingSink(true).sink]
  ctx.journaler.journal({ type: "a" })
  const handlers = createEventHandlers(ctx)
  await handlers["session.idle"]!({ sessionID: "p1" })
  const row = journalEntries(home).find((r) => r.type === "chain-verify")!
  assert.equal(row.ok, false)
  assert.equal(row.detail, "unanchored epoch refs")
})

test("session-end verify reports an anchored epoch absent from the journal", async () => {
  const { ctx, home } = coreWith({ epochEntries: 512, verifyOnSessionEnd: true })
  // An anchor retains an epoch the (empty) journal no longer contains: the
  // session-end verdict carries the absent-epoch detail, not "unanchored".
  ctx.journaler.store.recordAnchor({
    harness: "opencode",
    source: "opencode/shared",
    epoch: 5,
    sink: "session-state",
    root: "r",
    head: "h",
    ts: TS,
  })
  const handlers = createEventHandlers(ctx)
  await handlers["session.idle"]!({ sessionID: "p1" })
  const row = journalEntries(home).find((r) => r.type === "chain-verify")!
  assert.equal(row.ok, false)
  assert.match(String(row.detail), /anchored epoch opencode\/shared#5 absent from journal/)
})

test("a task retire under tamper evidence journals the epoch and publishes fail-open", async () => {
  const { ctx, home } = coreWith({ epochEntries: 512 })
  const { sink, refs } = recordingSink()
  ctx.journaler.bindAnchorSinks([sink])
  ctx.journaler.journal({ type: "gate", sessionID: "p1" })
  ctx.journaler.anchor("task-complete", "p1")
  await new Promise((resolve) => setTimeout(resolve, 10))
  const rows = journalEntries(home)
  assert.ok(rows.some((r) => r.type === "chain-epoch"))
  assert.equal(refs.length, 1)
})

test("a throwing sink at task retire journals anchor-publish and the pipeline continues", async () => {
  const { ctx, home } = coreWith({ epochEntries: 1 })
  ctx.journaler.bindAnchorSinks([recordingSink(true).sink])
  ctx.journaler.journal({ type: "gate", sessionID: "p1" })
  assert.doesNotThrow(() => ctx.journaler.anchor("task-complete", "p1"))
  await new Promise((resolve) => setTimeout(resolve, 10))
  const errors = journalEntries(home).filter((r) => r.type === "error")
  assert.ok(errors.some((r) => String(r.error).startsWith("anchor-publish:")))
})

test("a journaler-backed boot replay over a broken file journal journals the fold detail", async () => {
  const home = tmpDir()
  // The boot replay still walks the frozen last-file journal (the DB replay
  // fold lands with the ledger rewrite), so a tampered file row folds
  // broken at boot and the verdict is journaled through the journaler.
  const shared = path.join(home, "opencode", "turnstile.jsonl")
  fs.mkdirSync(path.dirname(shared), { recursive: true })
  const state = { prevHash: "" }
  const append = (entry: Record<string, unknown>): void => {
    const data = { ...entry, ts: TS }
    const hash = recordHash(state.prevHash, TS, data)
    fs.appendFileSync(
      shared,
      JSON.stringify({
        ...data,
        seq: state.prevHash === "" ? 1 : 2,
        prevHash: state.prevHash,
        hash,
      }) + "\n",
    )
    state.prevHash = hash
  }
  append({ type: "gate", sessionID: "p1", result: "PASS" })
  append({ type: "gate", sessionID: "p2", result: "PASS" })
  const lines = fs.readFileSync(shared, "utf8").trim().split("\n")
  const first = JSON.parse(lines[0]!) as Record<string, unknown>
  first.type = "edited"
  lines[0] = JSON.stringify(first)
  fs.writeFileSync(shared, lines.join("\n") + "\n")
  const h = makeFakeHost()
  const setup = turnstileSetup(h.host, {
    env: isolatedEnv(home),
    config: {
      home,
      tamperEvidence: {
        enabled: true,
        anchor: "session-state",
        epochEntries: 512,
        verifyOnSessionEnd: false,
      },
    },
  })
  const dispose = (await setup(h.host)) as () => void
  try {
    const replayErrors = journalEntries(home).filter((r) => r.type === "replay" && r.error === true)
    assert.ok(replayErrors.length > 0, "the broken family's replay error row is journaled")
    assert.match(String(replayErrors[0]!["detail"]), /hash mismatch/)
  } finally {
    dispose()
  }
})

test("session-end verify journals a failing verdict and toasts on a broken chain", async () => {
  const home = tmpDir()
  const h = makeFakeHost({ tui: true })
  const setup = turnstileSetup(h.host, {
    env: isolatedEnv(home),
    config: {
      home,
      tamperEvidence: {
        enabled: true,
        anchor: "session-state",
        epochEntries: 512,
        verifyOnSessionEnd: true,
      },
    },
  })
  const dispose = (await setup(h.host)) as () => void
  try {
    await callSession(h, "prompt", { sessionID: "p1" })
    // Tamper the first journaled row's payload through a raw connection.
    tamperRaw(path.join(home, "turnstile.db"), (db) => {
      const row = db.prepare("SELECT payload FROM entries WHERE seq = 1").get() as {
        payload: string
      }
      const payload = JSON.parse(row.payload) as Record<string, unknown>
      payload.type = "edited"
      db.prepare("UPDATE entries SET payload = ? WHERE seq = 1").run(canonicalJson(payload))
    })
    h.pushEvent({ type: "session.idle", properties: { sessionID: "p1" } })
    await waitUntil(() => journalEntries(home).some((r) => r.type === "chain-verify"))
    const row = journalEntries(home).find((r) => r.type === "chain-verify")!
    assert.equal(row.ok, false)
    assert.match(String(row.detail), /hash mismatch/)
    await waitUntil(() => h.toasts.length > 0)
    assert.match(h.toasts[0]!.message, /chain verify failed/)
  } finally {
    dispose()
  }
})

test("session-end verify journals a chain-verify error when verification throws", async () => {
  const home = tmpDir()
  // A plugin sink whose id getter passes the shape check once but throws
  // on the verify fan-out's second access makes verification throw
  // synchronously; the handler must journal the failure and never break
  // the idle event.
  const mod = path.join(home, "hostile-sink.mjs")
  fs.writeFileSync(
    mod,
    `let reads = 0
export default () => ({
  get id() {
    reads++
    if (reads > 1) throw new Error("hostile sink")
    return "hostile"
  },
  trustDomain: "external",
  publish() {},
  verify() { return { status: "missing", detail: "d" } },
})\n`,
  )
  const h = makeFakeHost({ tui: true })
  const setup = turnstile(h.host, {
    env: isolatedEnv(home),
    config: {
      home,
      tamperEvidence: {
        enabled: true,
        anchor: { plugin: pathToFileURL(mod).href },
        epochEntries: 512,
        verifyOnSessionEnd: true,
      },
    },
  })
  const dispose = (await setup(h.host)) as () => void
  try {
    await callSession(h, "prompt", { sessionID: "p1" })
    h.pushEvent({ type: "session.idle", properties: { sessionID: "p1" } })
    await waitUntil(() =>
      journalEntries(home).some((r) => String(r.error ?? "").startsWith("chain-verify:")),
    )
  } finally {
    dispose()
  }
})

test("setup journals anchor-sink warnings and resolution failures fail-open", async () => {
  const home = tmpDir()
  // (1) An unknown builtin degrades to a journaled anchor-sink warning.
  const h1 = makeFakeHost()
  const setup1 = turnstile(h1.host, {
    env: isolatedEnv(home),
    config: {
      home,
      tamperEvidence: {
        enabled: true,
        anchor: "no-such-sink",
        epochEntries: 512,
        verifyOnSessionEnd: false,
      },
    },
  })
  const dispose1 = (await setup1(h1.host)) as () => void
  dispose1()
  assert.ok(
    journalEntries(home).some((r) =>
      String(r.error ?? "").includes('anchor-sink: unknown builtin sink "no-such-sink"'),
    ),
  )
  // (2) A plugin sink whose id getter throws during the shape check makes
  // resolution itself throw; setup journals the failure and still registers
  // hooks.
  const mod = path.join(home, "hostile2.mjs")
  fs.writeFileSync(
    mod,
    `export default () => ({
  get id() {
    throw new Error("hostile bind")
  },
  trustDomain: "external",
  publish() {},
  verify() { return { status: "missing", detail: "d" } },
})\n`,
  )
  const home2 = tmpDir()
  const h2 = makeFakeHost()
  const setup2 = turnstile(h2.host, {
    env: isolatedEnv(home2),
    config: {
      home: home2,
      tamperEvidence: {
        enabled: true,
        anchor: { plugin: pathToFileURL(mod).href },
        epochEntries: 512,
        verifyOnSessionEnd: false,
      },
    },
  })
  const dispose2 = (await setup2(h2.host)) as () => void
  dispose2()
  assert.ok(
    journalEntries(home2).some((r) =>
      String(r.error ?? "").startsWith("anchor-sink: resolution failed:"),
    ),
  )
  assert.ok(Object.keys(h2.toolHooks).length > 0, "hooks still registered")
})

test("session-end verify journals chain-verify when enabled and nothing when off", async () => {
  const home = tmpDir()
  const h = makeFakeHost({ tui: true })
  const setup = turnstileSetup(h.host, {
    env: isolatedEnv(home),
    config: {
      home,
      tamperEvidence: {
        enabled: true,
        anchor: "session-state",
        epochEntries: 512,
        verifyOnSessionEnd: true,
      },
    },
  })
  const dispose = (await setup(h.host)) as () => void
  try {
    await callSession(h, "prompt", { sessionID: "p1" })
    h.pushEvent({ type: "session.idle", properties: { sessionID: "p1" } })
    await waitUntil(() => journalEntries(home).some((r) => r.type === "chain-verify"))
  } finally {
    dispose()
  }
})

test("session-end verify runs even when sessionSummary is off", async () => {
  const { ctx, home } = coreWith(
    { epochEntries: 1, verifyOnSessionEnd: true },
    { sessionSummary: "off" },
  )
  ctx.journaler.journal({ type: "a" })
  const handlers = createEventHandlers(ctx)
  await handlers["session.idle"]!({ sessionID: "p1" })
  const rows = journalEntries(home)
  assert.ok(
    rows.some((r) => r.type === "chain-verify"),
    "chain-verify journaled",
  )
  assert.equal(
    rows.some((r) => r.type === "session-summary"),
    false,
  )
})

test("session-end verify stays silent when verifyOnSessionEnd is off", async () => {
  const home = tmpDir()
  const h = makeFakeHost({ tui: true })
  const setup = turnstileSetup(h.host, {
    env: isolatedEnv(home),
    config: {
      home,
      tamperEvidence: {
        enabled: true,
        anchor: "session-state",
        epochEntries: 512,
        verifyOnSessionEnd: false,
      },
    },
  })
  const dispose = (await setup(h.host)) as () => void
  try {
    await callSession(h, "prompt", { sessionID: "p1" })
    h.pushEvent({ type: "session.idle", properties: { sessionID: "p1" } })
    await new Promise((resolve) => setTimeout(resolve, 50))
    assert.equal(journalEntries(home).filter((r) => r.type === "chain-verify").length, 0)
  } finally {
    dispose()
  }
})
