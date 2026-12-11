/**
 * @fileoverview Differential scenario `replay`: synthetic journal entry
 * sequences (valid entries, unknown kinds, malformed payloads, out-of-order
 * ts, `refusedApprove` last-wins pairs, `recovery:true` rows, interleaved
 * `prov:*` rows incl. a malformed payload, a retention cut) seeded into the
 * journal database and fed through the tree's boot replay
 * (`createLedgerForConfig`), diffing the restored gate state field-by-field
 * plus the replay-drop count (read through the ledger's `replayDrops`
 * accessor, not parsed back out of the journal).
 *
 * Stateful (journalers, database reads): runs one subprocess per tree.
 */

import { emit, normalize, seedJournalEntries, tmpMetricsDir, withModules } from "./driver-lib.mjs"

/**
 * A replay fixture: entries to seed through the journaler, raw payload rows
 * to insert directly (malformed shapes the journaler cannot produce), the
 * replay tail bound, and the retention-cut prefix to delete (rows at or
 * below that seq are cut and the oldest survivor is trust-root stamped).
 * @param {string} name The fixture name.
 * @param {Object[]} entries The entries to seed, in append order.
 * @param {number} tailLines The `replayTailLines` bound.
 * @param {{ rawPayloads?: string[], cutThrough?: number }} [extra] The raw
 *     payload rows and the retention-cut bound.
 * @returns {{name: string, entries: Object[], tailLines: number, rawPayloads: string[], cutThrough: number}} The fixture.
 */
function fixture(name, entries, tailLines, extra = {}) {
  return {
    name,
    entries,
    tailLines,
    rawPayloads: extra.rawPayloads ?? [],
    cutThrough: extra.cutThrough ?? 0,
  }
}

/** The `ts` values used to exercise cross-entry ordering. */
const T1 = "2026-01-01T00:00:00.000Z"
const T2 = "2026-01-02T00:00:00.000Z"
const T3 = "2026-01-03T00:00:00.000Z"
const T4 = "2026-01-04T00:00:00.000Z"

/** The replay fixtures, in run order. */
const FIXTURES = [
  fixture(
    "mixed-both-sinks",
    [
      { ts: T1, type: "gate", sessionID: "p1", raw: "c1", result: "FAIL" },
      { ts: T2, type: "gate", sessionID: "p1", raw: "c2", result: "PASS" },
      {
        ts: T3,
        type: "verdict",
        sessionID: "p1",
        raw: "c1",
        marker: "VERDICT: APPROVE crit=0 high=0 med=0 low=0",
        source: "task-result",
        agent: "reviewer",
      },
      { ts: T4, type: "ensemble", sessionID: "p1", agent: "reviewer", count: 2 },
    ],
    2000,
  ),
  fixture(
    "refused-approve",
    [
      { ts: T1, type: "ensemble", sessionID: "p1", agent: "reviewer", count: 1 },
      {
        ts: T2,
        type: "ensemble",
        sessionID: "p1",
        agent: "reviewer",
        count: 1,
        refusedApprove: true,
      },
      {
        ts: T3,
        type: "verdict",
        sessionID: "p1",
        raw: "c1",
        marker: "VERDICT: APPROVE crit=0 high=0 med=0 low=0",
        source: "task-result",
        agent: "reviewer",
      },
    ],
    2000,
  ),
  fixture(
    "refused-cleared",
    [
      {
        ts: T1,
        type: "ensemble",
        sessionID: "p1",
        agent: "reviewer",
        count: 1,
        refusedApprove: true,
      },
      {
        ts: T2,
        type: "ensemble",
        sessionID: "p1",
        agent: "reviewer",
        count: 2,
        refusedApprove: false,
      },
      {
        ts: T3,
        type: "verdict",
        sessionID: "p1",
        raw: "c1",
        marker: "VERDICT: APPROVE crit=0 high=0 med=0 low=0",
        source: "task-result",
        agent: "reviewer",
      },
    ],
    2000,
  ),
  fixture(
    "recovery-row",
    [
      { ts: T1, type: "gate", sessionID: "p1", raw: "c1", result: "PASS" },
      { ts: T2, type: "continuation", sessionID: "p1", recovery: true },
    ],
    2000,
  ),
  fixture(
    "malformed-and-unknown",
    [
      { ts: T1, type: "totally-unknown-kind", sessionID: "p1" },
      { ts: T2, type: "gate", sessionID: "p1", raw: "c1", result: "PASS" },
      { ts: T3, type: "prov:stated", sessionID: "p1", text: "hello" },
      { ts: T4, type: "prov:stated", sessionID: "p1", text: 42, future: { a: 1 } },
    ],
    2000,
    // The malformed shapes the journaler cannot produce, inserted raw: a
    // truncated JSON payload and a JSON null.
    { rawPayloads: ['{"ts":"t","type":"gate","sessionID":"p1","result":"PAS', "null"] },
  ),
  fixture(
    // The rotation-generation fixture, translated to the only fixture path
    // the database has: a retention cut through the older rows, the oldest
    // survivor trust-root stamped (the cut boundary's out-of-database
    // provenance), replayed with a tail bound above the survivor count.
    "retention-cut",
    [
      { ts: T1, type: "prov:stated", sessionID: "p1", text: "older prompt" },
      { ts: T2, type: "gate", sessionID: "p1", raw: "c1", result: "PASS" },
      { ts: T3, type: "tool", sessionID: "p1" },
      { ts: T4, type: "tool", sessionID: "p1" },
    ],
    5,
    { cutThrough: 1 },
  ),
  fixture(
    "tail-bound",
    [
      { ts: T1, type: "gate", sessionID: "p1", raw: "c1", result: "PASS" },
      { ts: T2, type: "tool", sessionID: "p1" },
      { ts: T3, type: "tool", sessionID: "p1" },
      { ts: T4, type: "gate", sessionID: "p1", raw: "c2", result: "FAIL" },
    ],
    3,
  ),
]

/**
 * Seeds a temp home with a fixture: the entries through the journaler, then
 * the raw payload rows and the retention cut through the storage port.
 * @param {string} treeRoot The tree root directory.
 * @param {{name: string, entries: Object[], tailLines: number, rawPayloads: string[], cutThrough: number}} fx
 *     The fixture.
 * @returns {Promise<string>} The temp turnstile home.
 */
async function seedFixture(treeRoot, fx) {
  const home = tmpMetricsDir()
  await seedJournalEntries(treeRoot, home, fx.entries)
  if (fx.rawPayloads.length === 0 && fx.cutThrough === 0) return home
  const { openScriptsDatabase } = await import("../db.mjs")
  const db = openScriptsDatabase({ TURNSTILE_HOME: home })
  try {
    db.store.withImmediateWrite((tx) => {
      let seq = tx.readChainHead("opencode", "p1")?.seq ?? 0
      for (const payload of fx.rawPayloads) {
        seq++
        tx.insertEntry({
          harness: "opencode",
          family: "p1",
          seq,
          ts: T1,
          type: "",
          sessionID: "p1",
          payload,
          prevHash: "",
          hash: "",
        })
      }
      if (fx.cutThrough > 0) {
        // The cut cursor is the boundary row's opaque token (the port cuts
        // through a cursor, not a seq): the row at the cut seq.
        const rows = tx.readEntries({ harness: "opencode", family: "p1" })
        const boundary = rows.find((r) => r.seq === fx.cutThrough)
        tx.deleteEntriesThrough("opencode", "p1", boundary.cursor)
        tx.stampTrustRoot("opencode", "p1")
      }
    })
  } finally {
    db.close()
  }
  return home
}

/**
 * Projects a restored gate state onto the decision-relevant fields. The
 * projection is fixed (not "everything except"): every field listed exists
 * in both the pre-decomposition and current trees, so the comparison is
 * meaningful across the whole ref range; display-only or later-added fields
 * (e.g. `planReviewPending`, `lastGateMarker`) are deliberately outside the
 * characterization surface.
 * @param {Object} state The restored GateState (or undefined).
 * @returns {unknown} The projected state, or "<<absent>>".
 */
function projectState(state) {
  if (state === undefined) return "<<absent>>"
  const fields = [
    "hasGatePass",
    "unverifiedPass",
    "hasPlanVerdict",
    "hasReviewApprove",
    "userWaiver",
    "userWaiverScope",
    "userWaiverConsumed",
    "reviewWaiverRounds",
    "humanApproval",
    "reviewerDispatches",
    "engaged",
    "stickyRelease",
    "handsOnRelease",
    "taskComplete",
    "activePlan",
    "approvedPlan",
    "approvedPlanKey",
    "plansSignature",
    "taskFingerprint",
    "replayGrace",
  ]
  const out = {}
  for (const f of fields) out[f] = normalize(state[f])
  return out
}

/**
 * Replays one fixture through a tree's ledger and renders the cell value:
 * the restored state plus the replay-drop count from the ledger's accessor
 * (the same drops the boot journals as telemetry, countable without parsing
 * the journal back).
 * @param {Object} ledger The tree's GateLedger.
 * @returns {{sessions: Object, drops: number}} The restored state + drop count.
 */
function replayCell(ledger) {
  const sessions = {}
  for (const sid of ["p1", "p2"]) {
    sessions[sid] = projectState(ledger.peek(sid))
  }
  return { sessions, drops: ledger.replayDrops() }
}

/**
 * Runs the replay fixtures against one tree.
 * @param {string} treeRoot The tree root directory.
 * @returns {Promise<{ok: boolean, cells?: Object, code?: string, module?: string}>}
 *     The scenario result.
 */
export async function scenario(treeRoot) {
  return withModules(
    treeRoot,
    ["src/config/config.ts", "src/journal/journal.ts", "src/state/ledger.ts"],
    async (modules) => {
      const { defaultConfig } = modules["src/config/config.ts"]
      const { createJournalerForConfig } = modules["src/journal/journal.ts"]
      const { createLedgerForConfig } = modules["src/state/ledger.ts"]
      const cells = {}
      for (const fx of FIXTURES) {
        const home = await seedFixture(treeRoot, fx)
        const config = { ...defaultConfig({}), home, trace: false }
        const journaler = createJournalerForConfig(config, {}, "opencode")
        const ledger = createLedgerForConfig(config, journaler, {
          maxSessions: 64,
          replayTailLines: fx.tailLines,
          observeSessions: 0,
          reviewerAgent: "reviewer",
          verifyReplay: false,
        })
        cells[`replay.${fx.name}`] = replayCell(ledger)
      }
      return cells
    },
  )
}

// Direct execution: `node driver-replay.mjs <treeRoot>` (subprocess mode).
if (process.argv[1] && import.meta.url === import.meta.resolve(process.argv[1])) {
  emit(await scenario(process.argv[2]))
}
