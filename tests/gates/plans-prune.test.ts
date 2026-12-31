/**
 * @fileoverview Tests for the plan store's maintenance surface
 * (`opencode-turnstile plans-prune`, src/gates/plans-prune.ts). It covers:
 *
 *  - the candidate selection: unshaped draft rows are picked, approved rows
 *    and canonical no-decomposition rows are kept, shaped and textless rows
 *    are kept, and an explicit `--key` picks rows the criterion cannot judge
 *    (deduped against the marker pick);
 *  - the deletion: every selected row goes in one write unit, zero
 *    candidates open no write unit, and a failing delete propagates;
 *  - the storage port's `allApprovals` read across harnesses and projects;
 *  - the CLI: dry-run default, `--apply`, `--project` narrowing, `--json`,
 *    `--help`, usage errors, a missing database, and an unusable database;
 *  - the router: `bin/cli.mjs plans-prune` spawns the TS shim and exits 0.
 *
 * All fixtures live in a temp home under the OS temp dir, never the repo.
 */

import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { test } from "node:test"
import { DatabaseSync } from "node:sqlite"

import { crippleEntriesTable, tmpDir } from "../support/helpers.ts"
import { closeDatabase, openDatabase } from "../../src/journal/db.ts"
import type { ApprovalRow, JournalStore } from "../../src/journal/store.ts"
import { projectScope } from "../../src/state/ledger.ts"
import {
  formatPlansPruneReport,
  prunePlanRows,
  pruneUnshapedPlans,
  selectPruneCandidates,
  type PruneCandidate,
} from "../../src/gates/plans-prune.ts"
import { DRAFT_SCHEME } from "../../src/gates/plans-store.ts"
import { CANONICAL_NO_DECOMPOSITION } from "../../src/markers/markers.ts"

const here = fileURLToPath(new URL(".", import.meta.url))
const pruneShim = join(here, "..", "..", "scripts", "plans-prune-main.ts")
const cliRouter = join(here, "..", "..", "bin", "cli.mjs")

/** A plan body carrying the shape marker (a row the marker criterion keeps). */
const SHAPED = "# Objective\n\nDo the thing.\n\n## Decomposition\n\n- chunk-1: a step\n"
/** A body with no marker (dispatch-boilerplate shape: a row the scan picks). */
const UNSHAPED = "# Objective\n\nImplement the thing per the dispatch instructions.\n"

/**
 * Builds one full approval row with test defaults.
 * @param overrides The fields to override (key and name usually).
 * @returns The complete approval row.
 */
function makeRow(overrides: Partial<ApprovalRow> & Pick<ApprovalRow, "key" | "name">): ApprovalRow {
  return {
    harness: "opencode",
    project: projectScope("/tmp/project-a"),
    scheme: DRAFT_SCHEME,
    updatedAt: "2026-12-20T10:00:00.000Z",
    createdAt: "2026-12-20T10:00:00.000Z",
    plan: UNSHAPED,
    provenance: null,
    names: [],
    ...overrides,
  }
}

/**
 * Spawns the plans-prune TS shim against a temp home, the way bin/cli.mjs
 * does (the type-stripping flag in front of the .ts entry).
 * @param dir The temp turnstile home.
 * @param args The arguments after the `plans-prune` subcommand.
 * @returns The spawn result with stdout/stderr coerced to strings.
 */
function runPrune(dir: string, args: string[] = []) {
  return spawnSync(process.execPath, ["--experimental-strip-types", pruneShim, ...args], {
    env: {
      ...process.env,
      TURNSTILE_HOME: dir,
      // Process warnings (the experimental-SQLite notice on Node 22) ride
      // stderr; assertions that hold stderr to real output stay version-safe.
      NODE_OPTIONS: [process.env.NODE_OPTIONS, "--no-warnings"]
        .filter((v) => v !== undefined && v !== "")
        .join(" "),
    },
    encoding: "utf8",
  })
}

/**
 * Spawns the bin/cli.mjs router the way a user's shell does.
 * @param dir The temp turnstile home.
 * @param args The arguments after the `plans-prune` subcommand.
 * @returns The spawn result with stdout/stderr coerced to strings.
 */
function runRouter(dir: string, args: string[] = []) {
  return spawnSync(process.execPath, [cliRouter, "plans-prune", ...args], {
    env: {
      ...process.env,
      TURNSTILE_HOME: dir,
      NODE_OPTIONS: [process.env.NODE_OPTIONS, "--no-warnings"]
        .filter((v) => v !== undefined && v !== "")
        .join(" "),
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
 * Seeds approval rows directly into a temp home's journal database.
 * @param home The temp turnstile home.
 * @param rows The rows to upsert.
 */
function seedRows(home: string, rows: ApprovalRow[]): void {
  const db = openDatabase(join(home, "turnstile.db"))
  try {
    for (const row of rows) db.store.upsertApproval(row)
  } finally {
    closeDatabase(db)
  }
}

/**
 * Reads every approval row back out of a temp home's journal database.
 * @param home The temp turnstile home.
 * @returns The stored rows.
 */
function readRows(home: string): ApprovalRow[] {
  const db = openDatabase(join(home, "turnstile.db"))
  try {
    return db.store.allApprovals()
  } finally {
    closeDatabase(db)
  }
}

test("selectPruneCandidates picks unshaped text rows and skips shaped and textless rows", () => {
  const unshaped = makeRow({ key: "k1", name: "garbage.md" })
  const shaped = makeRow({ key: "k2", name: "plan.md", plan: SHAPED })
  const textless = makeRow({ key: "k3", name: "legacy.md", plan: null })
  const picked = selectPruneCandidates([unshaped, shaped, textless], new Set())
  assert.deepEqual(
    picked.map((c) => c.row.key),
    ["k1"],
  )
  assert.equal(picked[0]!.reason, "unshaped")
})

test("--key selects a shaped row and a textless row, deduped against the marker pick", () => {
  const unshaped = makeRow({ key: "k1", name: "garbage.md" })
  const shaped = makeRow({ key: "k2", name: "shaped-nonplan.md", plan: SHAPED })
  const textless = makeRow({ key: "k3", name: "legacy.md", plan: null })
  const picked = selectPruneCandidates([unshaped, shaped, textless], new Set(["k2", "k3"]))
  assert.deepEqual(
    picked.map((c) => [c.row.key, c.reason]),
    [
      ["k1", "unshaped"],
      ["k2", "key"],
      ["k3", "key"],
    ],
  )
  // A row matching both criteria reports the marker reason once.
  const both = selectPruneCandidates([unshaped], new Set(["k1"]))
  assert.deepEqual(
    both.map((c) => c.reason),
    ["unshaped"],
  )
})

test("approved and legacy-untagged unshaped rows are never auto-selected", () => {
  const spec = makeRow({ key: "s1", name: "spec.md", scheme: "spec" })
  const legacy = makeRow({ key: "l1", name: "legacy.md", scheme: null, provenance: "human" })
  const draft = makeRow({ key: "d1", name: "draft.md" })
  const picked = selectPruneCandidates([spec, legacy, draft], new Set())
  assert.deepEqual(
    picked.map((c) => c.row.key),
    ["d1"],
  )
  // A protected unshaped row an explicit --key names reports `key`: the
  // scheme guard removes it from the draft criterion, so the key pick is
  // the only remaining reason (previously it reported `unshaped`).
  const keyed = selectPruneCandidates([spec, legacy], new Set(["s1", "l1"]))
  assert.deepEqual(
    keyed.map((c) => [c.row.key, c.reason]),
    [
      ["s1", "key"],
      ["l1", "key"],
    ],
  )
})

test("canonical no-decomposition plans are never auto-selected", () => {
  const declared = `${SHAPED.split("## Decomposition")[0]}${CANONICAL_NO_DECOMPOSITION}\n`
  const draft = makeRow({ key: "nd1", name: "declared-draft.md", plan: declared })
  const spec = makeRow({ key: "nd2", name: "declared-spec.md", scheme: "spec", plan: declared })
  assert.deepEqual(selectPruneCandidates([draft, spec], new Set()), [])
})

test("--key still selects an approved row the marker criterion keeps", () => {
  const spec = makeRow({ key: "s1", name: "shaped-spec.md", scheme: "spec", plan: SHAPED })
  assert.deepEqual(
    selectPruneCandidates([spec], new Set(["s1"])).map((c) => [c.row.key, c.reason]),
    [["s1", "key"]],
  )
})

test("prunePlanRows deletes every selected row in one write unit", () => {
  const home = tmpDir()
  const victim = makeRow({ key: "victim", name: "garbage.md" })
  const keeper = makeRow({ key: "keeper", name: "plan.md", plan: SHAPED })
  seedRows(home, [victim, keeper])
  const db = openDatabase(join(home, "turnstile.db"))
  try {
    const candidates: PruneCandidate[] = [{ row: victim, reason: "unshaped" }]
    assert.equal(prunePlanRows(db.store, candidates), 1)
  } finally {
    closeDatabase(db)
  }
  const after = readRows(home)
  assert.deepEqual(
    after.map((r) => r.key),
    ["keeper"],
  )
})

test("prunePlanRows opens no write unit when nothing is selected", () => {
  const opened: unknown[] = []
  const store = {
    withImmediateWrite: (fn: () => unknown) => {
      opened.push(fn)
      return fn()
    },
  } as unknown as JournalStore
  assert.equal(prunePlanRows(store, []), 0)
  assert.equal(opened.length, 0)
})

test("an empty project scope set selects nothing", () => {
  const home = tmpDir()
  seedRows(home, [
    makeRow({ key: "in-a", name: "a.md", project: projectScope("/tmp/project-a") }),
    makeRow({ key: "in-b", name: "b.md", project: projectScope("/tmp/project-b") }),
  ])
  const db = openDatabase(join(home, "turnstile.db"), { readOnly: true })
  try {
    const report = pruneUnshapedPlans(db.store, {
      apply: false,
      keys: new Set(),
      projects: new Set(),
    })
    assert.equal(report.scanned, 0)
    assert.deepEqual(report.selected, [])
  } finally {
    closeDatabase(db)
  }
})

test("a failing delete is attempted for every selected row and the error propagates", () => {
  const victim = makeRow({ key: "victim", name: "garbage.md" })
  const survivor = makeRow({ key: "survivor", name: "other.md" })
  const deleted: string[] = []
  const store = {
    withImmediateWrite: (
      fn: (tx: { deleteApproval: (h: string, p: string, k: string) => void }) => unknown,
    ) =>
      fn({
        deleteApproval: (_h, _p, key) => {
          deleted.push(key)
          if (key === "survivor") throw new Error("boom")
        },
      }),
  } as unknown as JournalStore
  const candidates: PruneCandidate[] = [
    { row: victim, reason: "unshaped" },
    { row: survivor, reason: "key" },
  ]
  assert.throws(() => prunePlanRows(store, candidates), /boom/)
  // The mock store attempts every delete before failing; the rollback
  // itself is pinned end-to-end by the real-database failing-apply test.
  assert.deepEqual(deleted, ["victim", "survivor"])
})

test("pruneUnshapedPlans scans, narrows by project scope, and reports without deleting on a dry run", () => {
  const home = tmpDir()
  const scopeA = projectScope("/tmp/project-a")
  const scopeB = projectScope("/tmp/project-b")
  const inA = makeRow({ key: "in-a", name: "a.md", project: scopeA })
  const inB = makeRow({ key: "in-b", name: "b.md", project: scopeB })
  seedRows(home, [inA, inB])
  const db = openDatabase(join(home, "turnstile.db"), { readOnly: true })
  try {
    const report = pruneUnshapedPlans(db.store, {
      apply: false,
      keys: new Set(),
      projects: new Set([scopeA]),
    })
    assert.equal(report.applied, false)
    assert.equal(report.scanned, 1)
    assert.equal(report.deleted, 0)
    assert.deepEqual(
      report.selected.map((c) => c.row.key),
      ["in-a"],
    )
  } finally {
    closeDatabase(db)
  }
  assert.equal(readRows(home).length, 2)
})

test("allApprovals reads rows across harnesses and projects in updated_at order, empty when none", () => {
  const emptyHome = tmpDir()
  assert.deepEqual(readRows(emptyHome), [])
  const home = tmpDir()
  const late = makeRow({
    key: "late",
    name: "late.md",
    harness: "claude-code",
    updatedAt: "2026-12-21T09:00:00.000Z",
  })
  const early = makeRow({ key: "early", name: "early.md", updatedAt: "2026-12-19T09:00:00.000Z" })
  seedRows(home, [late, early])
  const rows = readRows(home)
  assert.deepEqual(
    rows.map((r) => r.key),
    ["early", "late"],
  )
  assert.deepEqual(
    rows.map((r) => r.harness),
    ["opencode", "claude-code"],
  )
})

test("formatPlansPruneReport renders the header, the dry-run marker, and one line per row", () => {
  const row = makeRow({ key: "k1", name: "garbage.md", scheme: null, provenance: null })
  const dry = formatPlansPruneReport({
    applied: false,
    scanned: 3,
    deleted: 0,
    selected: [{ row, reason: "unshaped" }],
  })
  assert.match(dry, /plans-prune: 3 rows scanned, 1 selected \(dry run; nothing deleted\)/)
  assert.match(
    dry,
    /unshaped {2}garbage\.md {2}opencode {2}.* {2}- {2}- {2}2026-12-20T10:00:00\.000Z {2}key=k1/,
  )
  const applied = formatPlansPruneReport({ applied: true, scanned: 3, deleted: 1, selected: [] })
  assert.equal(applied, "plans-prune: 3 rows scanned, 0 selected")
})

test("the CLI dry-run default lists the unshaped rows and deletes nothing", () => {
  const home = tmpDir()
  seedRows(home, [
    makeRow({ key: "garbage", name: "garbage.md" }),
    makeRow({ key: "plan", name: "plan.md", plan: SHAPED }),
  ])
  const res = runPrune(home)
  assert.equal(code(res), 0)
  assert.match(res.stdout, /plans-prune: 2 rows scanned, 1 selected \(dry run; nothing deleted\)/)
  assert.match(res.stdout, /unshaped {2}garbage\.md/)
  assert.match(res.stdout, /key=garbage/)
  assert.deepEqual(
    readRows(home).map((r) => r.key),
    ["garbage", "plan"],
  )
})

test("the CLI --apply deletes the selected rows and keeps the shaped ones", () => {
  const home = tmpDir()
  seedRows(home, [
    makeRow({ key: "garbage", name: "garbage.md" }),
    makeRow({ key: "plan", name: "plan.md", plan: SHAPED }),
  ])
  const res = runPrune(home, ["--apply"])
  assert.equal(code(res), 0)
  assert.match(res.stdout, /plans-prune: 2 rows scanned, 1 selected\n/)
  assert.doesNotMatch(res.stdout, /dry run/)
  assert.deepEqual(
    readRows(home).map((r) => r.key),
    ["plan"],
  )
})

test("the CLI prunes only draft garbage; protected rows survive --apply on both harnesses", () => {
  const home = tmpDir()
  seedRows(home, [
    makeRow({ key: "garbage", name: "garbage.md" }),
    makeRow({
      key: "cc-spec",
      name: "cc-spec.md",
      scheme: "spec",
      provenance: "reviewer",
      harness: "claude-code",
      plan: UNSHAPED,
    }),
    makeRow({
      key: "cc-declared",
      name: "cc-declared.md",
      harness: "claude-code",
      plan: `# Objective\n\n${CANONICAL_NO_DECOMPOSITION}\n`,
    }),
    makeRow({
      key: "legacy",
      name: "legacy.md",
      scheme: null,
      provenance: "human",
      plan: UNSHAPED,
    }),
  ])
  const res = runPrune(home, ["--apply"])
  assert.equal(code(res), 0)
  assert.match(res.stdout, /plans-prune: 4 rows scanned, 1 selected\n/)
  assert.deepEqual(
    readRows(home)
      .map((r) => r.key)
      .sort(),
    ["cc-declared", "cc-spec", "legacy"],
  )
})

test("the CLI --key deletes a shaped non-plan row the marker criterion keeps", () => {
  const home = tmpDir()
  seedRows(home, [
    makeRow({ key: "shaped-key", name: "shaped-nonplan.md", scheme: "spec", plan: SHAPED }),
  ])
  const dry = runPrune(home, ["--key", "shaped-key"])
  assert.equal(code(dry), 0)
  assert.match(dry.stdout, /key {2}shaped-nonplan\.md/)
  assert.equal(readRows(home).length, 1)
  const apply = runPrune(home, ["--apply", "--key", "shaped-key"])
  assert.equal(code(apply), 0)
  assert.deepEqual(readRows(home), [])
})

test("the CLI --project narrows both selection modes to one project scope", () => {
  const home = tmpDir()
  const dirA = "/tmp/prune-project-a"
  seedRows(home, [
    makeRow({ key: "in-a", name: "a.md", project: projectScope(dirA) }),
    makeRow({ key: "in-b", name: "b.md", project: projectScope("/tmp/prune-project-b") }),
  ])
  const res = runPrune(home, ["--project", dirA])
  assert.equal(code(res), 0)
  assert.match(res.stdout, /plans-prune: 1 rows scanned, 1 selected/)
  assert.match(res.stdout, /key=in-a/)
  assert.doesNotMatch(res.stdout, /in-b/)
})

test("the CLI --json prints the machine-readable report envelope", () => {
  const home = tmpDir()
  seedRows(home, [makeRow({ key: "garbage", name: "garbage.md" })])
  const res = runPrune(home, ["--json"])
  assert.equal(code(res), 0)
  const envelope = JSON.parse(res.stdout) as {
    schema: number
    command: string
    data: {
      applied: boolean
      scanned: number
      deleted: number
      selected: Array<{ reason: string; key: string; name: string; scheme: string | null }>
    }
  }
  assert.equal(envelope.command, "plans-prune")
  assert.equal(envelope.data.applied, false)
  assert.equal(envelope.data.scanned, 1)
  assert.equal(envelope.data.deleted, 0)
  assert.deepEqual(
    envelope.data.selected.map((s) => [s.reason, s.key, s.name]),
    [["unshaped", "garbage", "garbage.md"]],
  )
})

test("the CLI --help prints the usage and exits 0", () => {
  const res = runPrune(tmpDir(), ["--help"])
  assert.equal(code(res), 0)
  assert.match(res.stdout, /Usage: opencode-turnstile plans-prune/)
})

test("a write failure during --apply exits 1 with the failure named", () => {
  const home = tmpDir()
  seedRows(home, [makeRow({ key: "garbage", name: "garbage.md" })])
  const dbPath = join(home, "turnstile.db")
  // Replace the delete trigger with one that raises: the open succeeds (the
  // trigger keeps its name, so the idempotent FTS re-apply skips it) but the
  // write unit fails and rolls back, so the run body reports the failure.
  const db = new DatabaseSync(dbPath)
  try {
    db.exec("DROP TRIGGER approvals_fts_delete")
    db.exec(
      "CREATE TRIGGER approvals_fts_delete AFTER DELETE ON approvals BEGIN" +
        " SELECT RAISE(rollback, 'injected write failure'); END;",
    )
  } finally {
    db.close()
  }
  const res = runPrune(home, ["--apply"])
  assert.equal(code(res), 1)
  assert.match(res.stderr, /plans-prune: /)
  // The write unit rolled back: the seeded row survives and the full-text
  // index still matches the table row for row.
  assert.deepEqual(
    readRows(home).map((r) => r.key),
    ["garbage"],
  )
  const check = new DatabaseSync(dbPath)
  try {
    const counts = check
      .prepare(
        "SELECT (SELECT count(*) FROM approvals) AS rows," +
          " (SELECT count(*) FROM approvals_fts) AS fts",
      )
      .get() as { rows: number; fts: number }
    assert.equal(counts.rows, 1)
    assert.equal(counts.fts, counts.rows)
  } finally {
    check.close()
  }
  const json = runPrune(home, ["--apply", "--json"])
  assert.equal(code(json), 1)
  const envelope = JSON.parse(json.stdout) as { error: { code: string } }
  assert.equal(envelope.error.code, "internal")
})

test("unknown flags and missing flag values are usage errors (exit 2)", () => {
  const home = tmpDir()
  const unknown = runPrune(home, ["--bogus"])
  assert.equal(code(unknown), 2)
  assert.match(unknown.stderr, /unknown argument "--bogus"/)
  const valueless = runPrune(home, ["--key"])
  assert.equal(code(valueless), 2)
  assert.match(valueless.stderr, /missing value for --key/)
  const valuelessProject = runPrune(home, ["--project"])
  assert.equal(code(valuelessProject), 2)
  assert.match(valuelessProject.stderr, /missing value for --project/)
  const jsonUsage = runPrune(home, ["--json", "--bogus"])
  assert.equal(code(jsonUsage), 2)
  const envelope = JSON.parse(jsonUsage.stdout) as { command: string; error: { code: string } }
  assert.equal(envelope.command, "plans-prune")
  assert.equal(envelope.error.code, "usage")
})

test("a missing journal database exits 0 with a note", () => {
  const res = runPrune(tmpDir())
  assert.equal(code(res), 0)
  assert.match(res.stdout, /no journal database at .*; nothing to prune/)
  const json = runPrune(tmpDir(), ["--json"])
  assert.equal(code(json), 0)
  const envelope = JSON.parse(json.stdout) as {
    command: string
    data: { applied: boolean; scanned: number; deleted: number; selected: unknown[] }
  }
  assert.equal(envelope.command, "plans-prune")
  assert.deepEqual(envelope.data, { applied: false, scanned: 0, deleted: 0, selected: [] })
  assert.match(json.stderr, /no journal database at/)
})

test("zero selected rows exits 0 with an empty selection", () => {
  const home = tmpDir()
  seedRows(home, [makeRow({ key: "plan", name: "plan.md", plan: SHAPED })])
  const res = runPrune(home)
  assert.equal(code(res), 0)
  assert.match(res.stdout, /plans-prune: 1 rows scanned, 0 selected/)
})

test("pruneUnshapedPlans deletes the selected rows when apply is set", () => {
  const home = tmpDir()
  seedRows(home, [
    makeRow({ key: "victim", name: "garbage.md" }),
    makeRow({ key: "plan", name: "plan.md", plan: SHAPED }),
  ])
  const db = openDatabase(join(home, "turnstile.db"))
  try {
    const report = pruneUnshapedPlans(db.store, { apply: true, keys: new Set() })
    assert.equal(report.applied, true)
    assert.equal(report.deleted, 1)
  } finally {
    closeDatabase(db)
  }
  assert.deepEqual(
    readRows(home).map((r) => r.key),
    ["plan"],
  )
})

test("--apply warns when the selection spans more than one harness/project scope", () => {
  const home = tmpDir()
  seedRows(home, [
    makeRow({ key: "in-a", name: "a.md", project: projectScope("/tmp/prune-scope-a") }),
    makeRow({ key: "in-b", name: "b.md", project: projectScope("/tmp/prune-scope-b") }),
  ])
  const dry = runPrune(home)
  assert.equal(code(dry), 0)
  assert.equal(dry.stderr, "")
  const apply = runPrune(home, ["--apply"])
  assert.equal(code(apply), 0)
  assert.match(apply.stderr, /warning: the selection spans 2 harness\/project scopes/)
  assert.deepEqual(readRows(home), [])
})

test("a --project scope matching no rows prints the no-match hint and exits 0", () => {
  const home = tmpDir()
  seedRows(home, [makeRow({ key: "in-a", name: "a.md" })])
  const res = runPrune(home, ["--project", "/tmp/prune-no-such-dir"])
  assert.equal(code(res), 0)
  assert.match(res.stderr, /the --project scope matched no rows; check the path for a typo/)
  assert.match(res.stdout, /plans-prune: 0 rows scanned, 0 selected/)
})

test("an unusable journal database exits 1 with the refusal named", () => {
  const home = tmpDir()
  seedRows(home, [makeRow({ key: "garbage", name: "garbage.md" })])
  const dbPath = join(home, "turnstile.db")
  // The shape-guard refusal path: a stamped file whose tables disagree with
  // the build's DDL is refused at open.
  crippleEntriesTable(dbPath)
  const res = runPrune(home)
  assert.equal(code(res), 1)
  assert.match(res.stderr, /plans-prune: /)
  const json = runPrune(home, ["--json"])
  assert.equal(code(json), 1)
  const envelope = JSON.parse(json.stdout) as { error: { code: string } }
  assert.equal(envelope.error.code, "internal")
})

test("the CLI router spawns the plans-prune surface and exits 0", () => {
  const res = runRouter(tmpDir(), ["--help"])
  assert.equal(code(res), 0)
  assert.match(res.stdout, /Usage: opencode-turnstile plans-prune/)
})
