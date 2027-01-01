/**
 * @fileoverview Plan-store tests: the row-to-scan derivation (textless-row
 * and hostile-name skips, sorted names, decomposition detection, the empty
 * sentinel key), the queued-draft overlay over a scan, the scan cache's
 * signature fast path and invalidation
 * branches (row change, project switch), the draft recorder's supersede and
 * fail-open paths, the pre-bind ingestion's no-rewrite rule, and the
 * active-plan, plan-text, and signature readers (including their fail-open
 * arms).
 */
import { test } from "node:test"
import assert from "node:assert/strict"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { closeDatabase, openDatabase } from "../../src/journal/db.ts"
import type { OpenedDatabase } from "../../src/journal/db.ts"
import type { ApprovalRow, JournalStore } from "../../src/journal/store.ts"
import {
  DRAFT_SCHEME,
  activePlan,
  approvalRowsForProject,
  carriesDecomposition,
  carriesPlanShape,
  createPlansScanCache,
  decompositionHeadingIndex,
  ingestMissingDraftPlan,
  ingestStrictDraftPlan,
  journalPlansUnreadable,
  mirrorPlanFile,
  planBodyKeys,
  planNameFromHeading,
  planStoreHoldsPlans,
  planText,
  plansDirFor,
  plansSignature,
  recordDraftPlan,
  resolvePlanRowName,
  scanFromRows,
  scanWithDraftRows,
  specKeyOf,
  type PlansStorePort,
} from "../../src/gates/plans-store.ts"
import { CANONICAL_NO_DECOMPOSITION } from "../../src/markers/markers.ts"
import { PROGRESS_HEADER } from "../../src/gates/plan-region.ts"
import { legacyProjectScope, projectScope } from "../../src/state/ledger.ts"

const PLAN = [
  PROGRESS_HEADER,
  "",
  "- chunk-1 — DONE",
  "",
  "# Objective",
  "",
  "Close the gates.",
  "",
  "## Decomposition",
  "",
  "- chunk-1: do it",
  "",
].join("\n")

/** Creates a scratch directory for one test's database file. */
function scratchDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "plans-store-"))
}

/**
 * Creates a project directory whose realpath differs from its lexical form
 * (a symlink inside a scratch dir), so the canonical and legacy scope
 * tokens are distinct and the dual-scope reads have two tokens to cover.
 * @returns The symlinked project directory path.
 */
function symlinkedDir(): string {
  const dir = scratchDir()
  const link = path.join(dir, "project")
  fs.symlinkSync(dir, link)
  return link
}

/** Opens a real database store over a fresh temp file, closed at process exit. */
function openedStore(): { port: PlansStorePort; opened: OpenedDatabase; dir: string } {
  const dir = scratchDir()
  const opened = openDatabase(path.join(dir, "t.db"))
  return {
    opened,
    dir,
    port: { harness: "test", store: opened.store, journal: () => {} },
  }
}

/** A row factory with the identity fields filled in. */
function row(overrides: Partial<ApprovalRow>): ApprovalRow {
  return {
    harness: "test",
    project: "proj",
    key: "k1",
    name: "plan.md",
    scheme: DRAFT_SCHEME,
    updatedAt: "2026-01-01T00:00:00.000Z",
    createdAt: "2026-01-01T00:00:00.000Z",
    plan: PLAN,
    provenance: null,
    names: [],
    ...overrides,
  }
}

test("plans-store: scanFromRows skips textless and hostile-name rows", () => {
  const scan = scanFromRows([
    row({ key: "k1", name: "plan.md", plan: PLAN }),
    row({ key: "k2", name: "legacy.md", plan: null }),
    row({ key: "k3", name: "../escape", plan: "text" }),
  ])
  assert.deepEqual(scan.names, ["plan.md"])
  assert.equal(scan.key, `plan.md:${scan.fileKeys.get("plan.md")}`)
})

test("plans-store: scanFromRows maps prior names to their row and skips current-name collisions", () => {
  const scan = scanFromRows([
    row({ key: "k1", name: "b.md", names: ["a.md", "b.md"] }),
    row({ key: "k2", name: "c.md", names: ["a.md"] }),
  ])
  assert.equal(scan.aliases.get("a.md"), "c.md", "the current row name wins a collision")
  assert.equal(scan.aliases.size, 1)
})

test("plans-store: scanWithDraftRows copies the alias map unchanged", () => {
  const scan = scanFromRows([row({ key: "k1", name: "b.md", names: ["a.md"] })])
  const merged = scanWithDraftRows(scan, [{ name: "d.md", body: PLAN }])
  assert.deepEqual([...merged.aliases], [...scan.aliases])
  assert.deepEqual([...merged.aliases.entries()], [["a.md", "b.md"]])
})

test("plans-store: carriesPlanShape admits the declaration and the heading, not prose", () => {
  assert.equal(carriesPlanShape(CANONICAL_NO_DECOMPOSITION), true)
  assert.equal(carriesPlanShape("# Plan: x\n## Decomposition\nchunk-1"), true)
  assert.equal(
    carriesPlanShape(
      "# Plan: x\nNo decomposition: 1 file, 1 independently testable outcomes (below trigger).",
    ),
    true,
  )
  assert.equal(carriesPlanShape("just prose"), false)
  assert.equal(carriesPlanShape("No decomposition sometimes, but paraphrased"), false)
})
test("plans-store: planStoreHoldsPlans tracks row presence, not decomposition", () => {
  // The cross-host invariant (#692): an empty scan allows; any text-bearing
  // row, decomposed or not, makes the gate enforce approval.
  assert.equal(planStoreHoldsPlans(scanFromRows([])), false)
  assert.equal(
    planStoreHoldsPlans(scanFromRows([row({ key: "k1", name: "plan.md", plan: PLAN })])),
    true,
  )
  const declarationOnly = row({
    key: "k2",
    name: "below-trigger.md",
    plan: `# Plan: below trigger\n\n${CANONICAL_NO_DECOMPOSITION}\n`,
  })
  assert.equal(planStoreHoldsPlans(scanFromRows([declarationOnly])), true)
  const markerless = row({ key: "k3", name: "note.md", plan: "just prose\n" })
  assert.equal(planStoreHoldsPlans(scanFromRows([markerless])), true)
})
test("plans-store: scanFromRows keeps a declaration-only row out of decomp", () => {
  const declarationOnly = row({
    key: "k1",
    name: "below-trigger.md",
    plan: `# Plan: below trigger\n\n${CANONICAL_NO_DECOMPOSITION}\n`,
  })
  const scan = scanFromRows([declarationOnly])
  assert.deepEqual(scan.names, ["below-trigger.md"])
  assert.deepEqual([...scan.decomp], [])
})
test("plans-store: planNameFromHeading truncates a long heading to the row-name cap", () => {
  const long = `# ${"feature ".repeat(40)}\n\nbody\n`
  const name = planNameFromHeading(long)
  assert.ok(name.length <= 128, `the derived name fits the cap: ${name.length}`)
  assert.match(name, /\.md$/)
  assert.ok(name.startsWith("feature-"), "the truncation is a prefix of the slug")
  // Deterministic: the same heading derives the same truncated name.
  assert.equal(planNameFromHeading(long), name)
  // The truncated name records: the long-heading plan no longer drops.
  const { port, opened } = openedStore()
  try {
    assert.equal(resolvePlanRowName(port, "/p", [], long), name)
    assert.equal(recordDraftPlan(port, "/p", name, long), true)
  } finally {
    closeDatabase(opened)
  }
})
test("plans-store: planNameFromHeading keeps a short heading unchanged", () => {
  assert.equal(planNameFromHeading("# Feature X\n\nbody\n"), "feature-x.md")
})
test("plans-store: scanFromRows detects decomposition and sorts names", () => {
  const plain = row({
    key: "k2",
    name: "a-plain.md",
    plan: "# no decomp",
    updatedAt: "2026-02-02T00:00:00.000Z",
  })
  const scan = scanFromRows([row({ key: "k1", name: "z-plan.md", plan: PLAN }), plain])
  assert.deepEqual(scan.names, ["a-plain.md", "z-plan.md"])
  assert.deepEqual([...scan.decomp], ["z-plan.md"])
  assert.equal(scan.decompFile, "z-plan.md")
  assert.notEqual(scan.fileKeys.get("z-plan.md"), scan.wholeFileKeys.get("z-plan.md"))
  assert.equal(scan.newestUpdatedAt, "2026-02-02T00:00:00.000Z", "the newest stamp wins")
})

test("plans-store: scanFromRows on no rows keys the empty sentinel", () => {
  const scan = scanFromRows([])
  assert.equal(scan.key, "empty")
  assert.equal(scan.names.length, 0)
  assert.equal(scan.decompFile, null)
  assert.equal(scan.newestUpdatedAt, null)
})

test("plans-store: scanWithDraftRows returns the scan unchanged for an empty queue", () => {
  const scan = scanFromRows([row({ key: "k1", name: "plan.md", plan: PLAN })])
  assert.equal(scanWithDraftRows(scan, []), scan)
})

test("plans-store: scanWithDraftRows overlays a decomposed draft into the scan", () => {
  const scan = scanFromRows([row({ key: "k1", name: "z-plan.md", plan: PLAN })])
  const draft = { name: "a-plan", body: "# A Plan\n\n## Decomposition\n\n- chunk-1\n" }
  const merged = scanWithDraftRows(scan, [draft])
  // The extension-less draft name lands under its .md form, and the merged
  // names list is re-sorted.
  assert.deepEqual(merged.names, ["a-plan.md", "z-plan.md"])
  assert.deepEqual([...merged.decomp].sort(), ["a-plan.md", "z-plan.md"])
  assert.equal(merged.decompFile, "a-plan.md", "the first sorted decomposed plan owns decompFile")
  assert.equal(merged.texts.get("a-plan.md"), draft.body)
  assert.equal(merged.fileKeys.get("a-plan.md"), specKeyOf(draft.body))
  // The key signature is recomputed over the merged maps.
  assert.deepEqual(merged.key.split(",").sort(), [
    `a-plan.md:${specKeyOf(draft.body)}`,
    `z-plan.md:${specKeyOf(PLAN)}`,
  ])
  // The queued row is not yet in the store, so freshness must not see it.
  assert.equal(merged.newestUpdatedAt, scan.newestUpdatedAt)
})

test("plans-store: scanWithDraftRows joins a non-decomposed draft without decomp", () => {
  const scan = scanFromRows([row({ key: "k1", name: "base.md", plan: "# Base\nplain text\n" })])
  const draft = { name: "notes.md", body: "# Supplied Plan\n\nDo the thing.\n" }
  const merged = scanWithDraftRows(scan, [draft])
  assert.deepEqual(merged.names, ["base.md", "notes.md"])
  assert.deepEqual([...merged.decomp], [], "the draft never enters decomp")
  assert.equal(merged.decompFile, null, "no decomposed plan, no decompFile")
  assert.equal(merged.texts.get("notes.md"), draft.body)
})

test("plans-store: a rows-signature hit returns the cached scan without rehashing", () => {
  const { port, opened } = openedStore()
  try {
    recordDraftPlan(port, "/p", "plan.md", PLAN)
    const cache = createPlansScanCache(port)
    const s1 = cache.get("/p")
    const s2 = cache.get("/p")
    assert.equal(s2, s1)
  } finally {
    closeDatabase(opened)
  }
})

test("plans-store: a new draft invalidates the cache and changes the key", () => {
  const { port, opened } = openedStore()
  try {
    recordDraftPlan(port, "/p", "plan.md", PLAN)
    const cache = createPlansScanCache(port)
    const s1 = cache.get("/p")
    recordDraftPlan(port, "/p", "plan.md", PLAN.replace("Close the gates.", "Shut the gates."))
    const s2 = cache.get("/p")
    assert.notEqual(s2, s1)
    assert.notEqual(s2.key, s1.key)
    assert.deepEqual(s2.names, ["plan.md"])
  } finally {
    closeDatabase(opened)
  }
})

test("plans-store: a project switch rebuilds and never serves the other project's scan", () => {
  const { port, opened } = openedStore()
  try {
    recordDraftPlan(port, "/a", "plan.md", "## Decomposition")
    recordDraftPlan(port, "/b", "plan.md", "# Not Decomp")
    const cache = createPlansScanCache(port)
    const a = cache.get("/a")
    const b = cache.get("/b")
    assert.deepEqual([...a.decomp], ["plan.md"])
    assert.deepEqual([...b.decomp], [])
    assert.notEqual(b, a)
    const aAgain = cache.get("/a")
    assert.deepEqual([...aAgain.decomp], ["plan.md"])
    assert.equal(aAgain.key, a.key)
  } finally {
    closeDatabase(opened)
  }
})

test("plans-store: a store error throws out of the cache to the caller's fail-open", () => {
  const journal: unknown[] = []
  const port: PlansStorePort = {
    harness: "test",
    store: {
      approvalsForProject: () => {
        throw new Error("boom")
      },
    } as unknown as JournalStore,
    journal: (e) => journal.push(e),
  }
  const cache = createPlansScanCache(port)
  assert.throws(() => cache.get("/p"))
  journalPlansUnreadable(port, new Error("boom"))
  assert.equal(journal.length, 1)
})

test("plans-store: recordDraftPlan rejects a hostile name and empty text", () => {
  const { port, opened } = openedStore()
  try {
    assert.equal(recordDraftPlan(port, "/p", "../escape", PLAN), false)
    assert.equal(recordDraftPlan(port, "/p", "plan.md", ""), false)
    assert.equal(port.store.approvalsForProject("test", projectScope("/p")).length, 0)
  } finally {
    closeDatabase(opened)
  }
})

test("plans-store: recordDraftPlan stores an extension-less name at the length cap under its raw form", () => {
  const { port, opened } = openedStore()
  try {
    // 127 chars + ".md" would overflow the 128-char name cap, so the raw
    // sanitized form is stored instead of the row being dropped.
    const longName = "a".repeat(127)
    assert.equal(recordDraftPlan(port, "/p", longName, PLAN), true)
    // A shorter extension-less name still gains the extension (distinct text:
    // the row key is the content hash, so identical text would collapse the
    // two rows onto one key).
    assert.equal(recordDraftPlan(port, "/p", "short", PLAN + "more\n"), true)
    const names = port.store
      .approvalsForProject("test", projectScope("/p"))
      .map((r) => r.name)
      .sort()
    assert.deepEqual(names, [longName, "short.md"])
  } finally {
    closeDatabase(opened)
  }
})

test("plans-store: recordDraftPlan supersedes an earlier row under the same name", () => {
  const { port, opened } = openedStore()
  try {
    assert.equal(recordDraftPlan(port, "/p", "plan.md", PLAN), true)
    assert.equal(recordDraftPlan(port, "/p", "plan.md", "## Decomposition\n- chunk-1"), true)
    const rows = port.store.approvalsForProject("test", projectScope("/p"))
    assert.equal(rows.length, 1)
    assert.equal(rows[0]!.plan, "## Decomposition\n- chunk-1")
    assert.equal(rows[0]!.scheme, DRAFT_SCHEME)
  } finally {
    closeDatabase(opened)
  }
})

test("plans-store: a same-content re-record under a new name renames the row and records the prior name", () => {
  const { port, opened } = openedStore()
  try {
    assert.equal(recordDraftPlan(port, "/p", "a.md", PLAN), true)
    assert.equal(recordDraftPlan(port, "/p", "b.md", PLAN), true)
    const rows = port.store.approvalsForProject("test", projectScope("/p"))
    assert.equal(rows.length, 1, "the same content key is one row")
    assert.equal(rows[0]!.name, "b.md")
    assert.deepEqual(rows[0]!.names, ["a.md"])
  } finally {
    closeDatabase(opened)
  }
})

test("plans-store: an unchanged-name re-record keeps the row's name history", () => {
  const { port, opened } = openedStore()
  try {
    assert.equal(recordDraftPlan(port, "/p", "a.md", PLAN), true)
    assert.equal(recordDraftPlan(port, "/p", "b.md", PLAN), true)
    assert.equal(recordDraftPlan(port, "/p", "b.md", PLAN), true)
    const rows = port.store.approvalsForProject("test", projectScope("/p"))
    assert.deepEqual(rows[0]!.names, ["a.md"], "no duplicate history entry")
  } finally {
    closeDatabase(opened)
  }
})

test("plans-store: a re-record chain accumulates each prior name once", () => {
  const { port, opened } = openedStore()
  try {
    assert.equal(recordDraftPlan(port, "/p", "a.md", PLAN), true)
    assert.equal(recordDraftPlan(port, "/p", "b.md", PLAN), true)
    assert.equal(recordDraftPlan(port, "/p", "c.md", PLAN), true)
    const rows = port.store.approvalsForProject("test", projectScope("/p"))
    assert.equal(rows[0]!.name, "c.md")
    assert.deepEqual(rows[0]!.names, ["a.md", "b.md"])
  } finally {
    closeDatabase(opened)
  }
})

test("plans-store: an identical re-record keeps the existing row's scheme", () => {
  const { port, opened } = openedStore()
  try {
    assert.equal(recordDraftPlan(port, "/p", "plan.md", PLAN), true)
    // Approve the row (the durable store's scheme flip), then re-record the
    // byte-identical plan: the approval must survive the re-record.
    const scope = projectScope("/p")
    const key = port.store.approvalsForProject("test", scope)[0]!.key
    port.store.upsertApproval({
      harness: "test",
      project: scope,
      key,
      name: "plan.md",
      scheme: "spec",
      updatedAt: "2026-01-02T00:00:00.000Z",
      createdAt: "2026-01-01T00:00:00.000Z",
      plan: PLAN,
      provenance: null,
      names: [],
    })
    const approved = port.store.approvalsForProject("test", scope)[0]!
    assert.equal(approved.scheme, "spec")
    assert.equal(recordDraftPlan(port, "/p", "plan.md", PLAN), true)
    const rows = port.store.approvalsForProject("test", scope)
    assert.equal(rows.length, 1)
    assert.equal(rows[0]!.scheme, "spec", "the approval scheme survived the re-record")
    assert.equal(rows[0]!.createdAt, approved.createdAt, "createdAt survived the re-record")
  } finally {
    closeDatabase(opened)
  }
})

test("plans-store: approvalRowsForProject appends the legacy-scope rows the canonical read misses", () => {
  const { port, opened } = openedStore()
  try {
    const link = symlinkedDir()
    recordDraftPlan(port, link, "plan.md", PLAN)
    const legacy = legacyProjectScope(link)
    port.store.upsertApproval(
      row({ project: legacy, key: "k-legacy", name: "migrated.md", scheme: "spec", plan: null }),
    )
    const rows = approvalRowsForProject(port, link)
    assert.deepEqual(
      rows.map((r) => r.project),
      [projectScope(link), legacy],
    )
  } finally {
    closeDatabase(opened)
  }
})

test("plans-store: approvalRowsForProject drops a legacy-scope row whose key the canonical side holds", () => {
  const { port, opened } = openedStore()
  try {
    const link = symlinkedDir()
    const canonical = projectScope(link)
    recordDraftPlan(port, link, "plan.md", PLAN)
    const key = port.store.approvalsForProject("test", canonical)[0]!.key
    port.store.upsertApproval(
      row({ project: legacyProjectScope(link), key, name: "plan.md", scheme: "spec", plan: null }),
    )
    const rows = approvalRowsForProject(port, link)
    assert.equal(rows.length, 1, "the shared identity collapsed to one row")
    assert.equal(rows[0]!.project, canonical, "the canonical side won the identity")
  } finally {
    closeDatabase(opened)
  }
})

test("plans-store: approvalRowsForProject dedupes a token-blind store stub's duplicate rows", () => {
  const port: PlansStorePort = {
    harness: "test",
    store: {
      approvalsForProject: () => [row({ key: "k1" }), row({ key: "k1", name: "dupe.md" })],
    } as unknown as JournalStore,
    journal: () => {},
  }
  assert.equal(approvalRowsForProject(port, "/p").length, 1)
})

test("plans-store: a re-record preserves a migrated legacy-scope approval and deletes the residue", () => {
  const { port, opened } = openedStore()
  try {
    const link = symlinkedDir()
    const canonical = projectScope(link)
    const legacy = legacyProjectScope(link)
    port.store.upsertApproval(
      row({ project: legacy, key: specKeyOf(PLAN), name: "plan.md", scheme: "spec", plan: null }),
    )
    assert.equal(recordDraftPlan(port, link, "plan.md", PLAN), true)
    const canonicalRow = port.store.approvalsForProject("test", canonical).at(-1)!
    assert.equal(canonicalRow.scheme, "spec", "the migrated approval survived the re-record")
    assert.equal(canonicalRow.plan, PLAN)
    assert.equal(port.store.approvalsForProject("test", legacy).length, 0, "no legacy residue")
  } finally {
    closeDatabase(opened)
  }
})

test("plans-store: planNameFromHeading slugs the first heading and drops degenerate ones", () => {
  assert.equal(planNameFromHeading("# Feature X!\n\nbody\n"), "feature-x.md")
  assert.equal(planNameFromHeading("no heading\n"), "")
  // A heading of only non-name characters slugs to nothing: no row name.
  assert.equal(planNameFromHeading("# --- \n"), "")
})

test("plans-store: recordDraftPlan journals and reports false on a store error", () => {
  const journal: unknown[] = []
  const port: PlansStorePort = {
    harness: "test",
    store: {
      approvalsForProject: () => {
        throw new Error("boom")
      },
    } as unknown as JournalStore,
    journal: (e) => journal.push(e),
  }
  assert.equal(recordDraftPlan(port, "/p", "plan.md", PLAN), false)
  assert.equal(journal.length, 1)
})

test("plans-store: ingestMissingDraftPlan leaves an existing row untouched", () => {
  const { port, opened } = openedStore()
  try {
    recordDraftPlan(port, "/p", "plan.md", PLAN)
    assert.equal(ingestMissingDraftPlan(port, "/p", "plan.md", "## other"), true)
    const rows = port.store.approvalsForProject("test", projectScope("/p"))
    assert.equal(rows.length, 1)
    assert.equal(rows[0]!.plan, PLAN)
  } finally {
    closeDatabase(opened)
  }
})

test("plans-store: ingestMissingDraftPlan records a missing plan and rejects a hostile name", () => {
  const { port, opened } = openedStore()
  try {
    assert.equal(ingestMissingDraftPlan(port, "/p", "plan.md", PLAN), true)
    assert.equal(planText(port, "/p", "plan.md"), PLAN)
    assert.equal(ingestMissingDraftPlan(port, "/p", "../escape", PLAN), false)
  } finally {
    closeDatabase(opened)
  }
})

test("plans-store: ingestMissingDraftPlan ignores a prompt that only names the plan", () => {
  const { port, opened } = openedStore()
  try {
    const mention = "GATE: PASS — approve notes.md and continue with the next chunk"
    assert.equal(ingestMissingDraftPlan(port, "/p", "notes.md", mention), false)
    assert.equal(planText(port, "/p", "notes.md"), null)
    assert.equal(port.store.approvalsForProject("test", projectScope("/p")).length, 0)
  } finally {
    closeDatabase(opened)
  }
})

test("plans-store: ingestMissingDraftPlan records a plan carried in a fenced block", () => {
  const { port, opened } = openedStore()
  try {
    const carried = `Here is the plan for notes.md:\n\n\`\`\`md\n${PLAN}\`\`\`\n`
    assert.equal(ingestMissingDraftPlan(port, "/p", "notes.md", carried), true)
    assert.equal(planText(port, "/p", "notes.md"), PLAN)
  } finally {
    closeDatabase(opened)
  }
})

test("plans-store: ingestMissingDraftPlan ignores a long prompt that only mentions the plan", () => {
  const { port, opened } = openedStore()
  try {
    const mention =
      "GATE: PASS — approve notes.md, the plan looks solid, please go ahead with the executor dispatch"
    assert.ok(mention.length >= 64)
    assert.equal(ingestMissingDraftPlan(port, "/p", "notes.md", mention), false)
    assert.equal(planText(port, "/p", "notes.md"), null)
    assert.equal(port.store.approvalsForProject("test", projectScope("/p")).length, 0)
  } finally {
    closeDatabase(opened)
  }
})

test("plans-store: ingestMissingDraftPlan records a fence-free heading text without a marker", () => {
  const { port, opened } = openedStore()
  try {
    // A planner-style bare plan prompt: no fences, no `## Decomposition`
    // marker, but an ATX heading makes it plan-shaped enough to land.
    const carried = "# Supplied Plan\n\nDo the thing.\n"
    assert.equal(ingestMissingDraftPlan(port, "/p", "notes.md", carried), true)
    assert.equal(planText(port, "/p", "notes.md"), carried)
  } finally {
    closeDatabase(opened)
  }
})

test("plans-store: ingestMissingDraftPlan ignores a whole prompt that only cites the marker in prose", () => {
  const { port, opened } = openedStore()
  try {
    // The marker appears only mid-sentence, so the whole-text admission
    // must not carry the prompt in as a plan.
    const carried =
      "PLAN APPROVED: notes.md; the plan's `## Decomposition` section covers the split\n"
    assert.equal(ingestMissingDraftPlan(port, "/p", "notes.md", carried), false)
    assert.equal(planText(port, "/p", "notes.md"), null)
    assert.equal(port.store.approvalsForProject("test", projectScope("/p")).length, 0)
  } finally {
    closeDatabase(opened)
  }
})

test("plans-store: ingestMissingDraftPlan records a fence-free whole text with a line-start heading", () => {
  const { port, opened } = openedStore()
  try {
    const carried = "PLAN APPROVED: notes.md\n\n## Decomposition\n\n- chunk-1\n"
    assert.equal(ingestMissingDraftPlan(port, "/p", "notes.md", carried), true)
    assert.equal(planText(port, "/p", "notes.md"), carried)
  } finally {
    closeDatabase(opened)
  }
})

test("plans-store: ingestMissingDraftPlan records a whole text whose marker is a line-start H1", () => {
  const { port, opened } = openedStore()
  try {
    const carried = "PLAN APPROVED: notes.md\n\n# Decomposition\n\n- chunk-1\n"
    assert.equal(ingestMissingDraftPlan(port, "/p", "notes.md", carried), true)
    assert.equal(planText(port, "/p", "notes.md"), carried)
  } finally {
    closeDatabase(opened)
  }
})

test("plans-store: ingestMissingDraftPlan records a declaration-only below-trigger plan", () => {
  const { port, opened } = openedStore()
  try {
    // No heading and no fence: only the canonical no-decomposition
    // declaration can admit this below-trigger plan.
    const carried = `PLAN APPROVED: notes.md\n\n${CANONICAL_NO_DECOMPOSITION}\n`
    assert.equal(ingestMissingDraftPlan(port, "/p", "notes.md", carried), true)
    assert.equal(planText(port, "/p", "notes.md"), carried)
  } finally {
    closeDatabase(opened)
  }
})

test("plans-store: ingestMissingDraftPlan ignores a short fenced block with no heading", () => {
  const { port, opened } = openedStore()
  try {
    const carried = "```\njust a snippet\n```"
    assert.equal(ingestMissingDraftPlan(port, "/p", "notes.md", carried), false)
    assert.equal(planText(port, "/p", "notes.md"), null)
  } finally {
    closeDatabase(opened)
  }
})
test("plans-store: ingestMissingDraftPlan ignores a long fenced block with no plan-structure marker", () => {
  const { port, opened } = openedStore()
  try {
    // A long fenced body without a heading is a log or snippet, not a plan:
    // the length heuristic is gone, the marker is required for fences too.
    const body = `${"error: retry failed; backing off; attempt "}`.repeat(4)
    const carried = `\`\`\`\n${body}\n\`\`\``
    assert.ok(body.length >= 64)
    assert.doesNotMatch(body, /(?:^|\n)#{1,6} \S/)
    assert.equal(ingestMissingDraftPlan(port, "/p", "notes.md", carried), false)
    assert.equal(planText(port, "/p", "notes.md"), null)
    assert.equal(port.store.approvalsForProject("test", projectScope("/p")).length, 0)
  } finally {
    closeDatabase(opened)
  }
})
test("plans-store: ingestMissingDraftPlan skips a heading-less fence and records the plan that follows", () => {
  const { port, opened } = openedStore()
  try {
    // The first fence must not shadow a real plan later in the same text:
    // a heading-less fence is skipped and the plan after it is what lands.
    const carried =
      "```\nraw output without any heading, quite a lot of it to be sure\n```\n" +
      `And here is the plan:\n\n\`\`\`md\n${PLAN}\`\`\`\n`
    assert.equal(ingestMissingDraftPlan(port, "/p", "notes.md", carried), true)
    assert.equal(planText(port, "/p", "notes.md"), PLAN)
  } finally {
    closeDatabase(opened)
  }
})

test("plans-store: ingestMissingDraftPlan skips a heading fence and records the decomposition plan that follows", () => {
  const { port, opened } = openedStore()
  try {
    // A fenced shell comment carries a `#` line but is not a plan: the
    // fence carrying `## Decomposition` is the one that lands, wherever it
    // sits in the text.
    const carried =
      "approve notes.md — steps:\n\n```bash\n# install deps\nnpm ci\n```\n\n" +
      `Here is the plan:\n\n\`\`\`md\n${PLAN}\`\`\`\n`
    assert.equal(ingestMissingDraftPlan(port, "/p", "notes.md", carried), true)
    assert.equal(planText(port, "/p", "notes.md"), PLAN)
  } finally {
    closeDatabase(opened)
  }
})

test("plans-store: ingestMissingDraftPlan ignores fences with headings but no decomposition", () => {
  const { port, opened } = openedStore()
  try {
    // Heading-bearing fences without `## Decomposition` are snippets, not
    // plans: nothing is ingested, and no fence shadows another.
    const carried = "```\n# build\nmake all\n```\n\n```\n# deploy\nship it\n```\n"
    assert.equal(ingestMissingDraftPlan(port, "/p", "notes.md", carried), false)
    assert.equal(planText(port, "/p", "notes.md"), null)
    assert.equal(port.store.approvalsForProject("test", projectScope("/p")).length, 0)
  } finally {
    closeDatabase(opened)
  }
})

test("plans-store: recordDraftPlan supersedes inside one withImmediateWrite unit", () => {
  const { port, opened } = openedStore()
  try {
    recordDraftPlan(port, "/p", "plan.md", PLAN)
    const units: string[][] = []
    const original = port.store.withImmediateWrite.bind(port.store)
    port.store.withImmediateWrite = (fn) =>
      original((tx) => {
        const ops: string[] = []
        const spy = {
          ...tx,
          deleteApproval: (h: string, p: string, k: string) => {
            ops.push(`delete:${k}`)
            tx.deleteApproval(h, p, k)
          },
          upsertApproval: (r: ApprovalRow) => {
            ops.push(`upsert:${r.key}`)
            tx.upsertApproval(r)
          },
        }
        units.push(ops)
        return fn(spy)
      })
    assert.equal(recordDraftPlan(port, "/p", "plan.md", "## Decomposition\n- chunk-1"), true)
    assert.equal(units.length, 1)
    // The delete and the upsert ran inside the same unit: a crash between
    // them can no longer drop the plan.
    assert.equal(units[0]!.length, 2)
    assert.match(units[0]![0]!, /^delete:/)
    assert.match(units[0]![1]!, /^upsert:/)
    const rows = port.store.approvalsForProject("test", projectScope("/p"))
    assert.equal(rows.length, 1)
    assert.equal(rows[0]!.plan, "## Decomposition\n- chunk-1")
  } finally {
    closeDatabase(opened)
  }
})

test("plans-store: recordDraftPlan journals and reports false when the write unit fails", () => {
  const journal: unknown[] = []
  const { port, opened } = openedStore()
  try {
    recordDraftPlan(port, "/p", "plan.md", PLAN)
    const failing: PlansStorePort = {
      ...port,
      store: {
        ...port.store,
        withImmediateWrite: () => {
          throw new Error("boom")
        },
      },
      journal: (e) => journal.push(e),
    }
    assert.equal(recordDraftPlan(failing, "/p", "plan.md", "## Decomposition\n- chunk-2"), false)
    assert.equal(journal.length, 1)
  } finally {
    closeDatabase(opened)
  }
})

test("plans-store: planNameFromHeading ignores a heading inside a fenced block", () => {
  const carried = "```\n# not a title\nmake all\n```\n\n# Real Title\n"
  assert.equal(planNameFromHeading(carried), "real-title.md")
})

test("plans-store: a task-specific first heading resolves to a unique row name and agrees with a named candidate", () => {
  const titled = "# Plan: fix login redirect loop\n\nClose the row-identity gap.\n"
  const other = "# Plan: another task entirely\n\nOther work.\n"
  assert.equal(planNameFromHeading(titled), "plan-fix-login-redirect-loop.md")
  const { port, opened } = openedStore()
  try {
    assert.equal(resolvePlanRowName(port, "/p", [], titled), "plan-fix-login-redirect-loop.md")
    recordDraftPlan(port, "/p", "plan-fix-login-redirect-loop.md", titled)
    recordDraftPlan(port, "/p", "plan-another-task-entirely.md", other)
    assert.equal(
      resolvePlanRowName(port, "/p", ["plan-fix-login-redirect-loop.md"], titled),
      "plan-fix-login-redirect-loop.md",
      "the prompt's candidate agrees with the heading, so the heading name stands",
    )
    assert.equal(
      resolvePlanRowName(port, "/p", ["Plan-Fix-Login-Redirect-Loop.md"], titled),
      "plan-fix-login-redirect-loop.md",
      "the agreement with the heading is case-insensitive",
    )
  } finally {
    closeDatabase(opened)
  }
})

test("plans-store: a title-less template plan still resolves to its first heading's name", () => {
  const legacy = "# Objective\n\nClose the gates.\n"
  assert.equal(planNameFromHeading(legacy), "objective.md")
  const { port, opened } = openedStore()
  try {
    assert.equal(resolvePlanRowName(port, "/p", [], legacy), "objective.md")
  } finally {
    closeDatabase(opened)
  }
})

test("plans-store: planNameFromHeading derives the name from a deeper heading title", () => {
  assert.equal(
    planNameFromHeading("## Plan: fix login redirect loop\n\n## Decomposition\n\n- chunk\n"),
    "plan-fix-login-redirect-loop.md",
  )
  assert.equal(planNameFromHeading("### Plan: deep title\n\nbody\n"), "plan-deep-title.md")
})

test("plans-store: planNameFromHeading falls through a degenerate shallower heading", () => {
  assert.equal(planNameFromHeading("# --- \n## Real Title\n"), "real-title.md")
})

test("plans-store: resolvePlanRowName lets a deeper heading own the row over a stored candidate", () => {
  const titled = "## Plan: h2 titled plan\n\n## Decomposition\n\n- chunk\n"
  const { port, opened } = openedStore()
  try {
    assert.equal(resolvePlanRowName(port, "/p", [], titled), "plan-h2-titled-plan.md")
    recordDraftPlan(port, "/p", "stored-row.md", "## Decomposition\n- other\n")
    assert.equal(
      resolvePlanRowName(port, "/p", ["stored-row.md"], titled),
      "plan-h2-titled-plan.md",
      "the heading name stands over a candidate naming a different existing row",
    )
    assert.equal(
      resolvePlanRowName(port, "/p", ["Plan-H2-Titled-Plan.md"], titled),
      "plan-h2-titled-plan.md",
      "the agreement with the H2 heading is case-insensitive",
    )
  } finally {
    closeDatabase(opened)
  }
})

test("plans-store: two plans with distinct title headings record as two coexisting rows", () => {
  const first = "# Plan: first task\n\nFirst work.\n"
  const second = "# Plan: second task\n\nSecond work.\n"
  const { port, opened } = openedStore()
  try {
    assert.equal(recordDraftPlan(port, "/p", "plan-first-task.md", first), true)
    assert.equal(recordDraftPlan(port, "/p", "plan-second-task.md", second), true)
    const rows = port.store
      .approvalsForProject("test", projectScope("/p"))
      .filter((r) => r.plan !== null)
    assert.deepEqual(
      rows.map((r) => r.name).sort(),
      ["plan-first-task.md", "plan-second-task.md"],
      "neither delivery supersedes the other",
    )
    assert.equal(planText(port, "/p", "plan-first-task.md"), first)
    assert.equal(planText(port, "/p", "plan-second-task.md"), second)
  } finally {
    closeDatabase(opened)
  }
})

test("plans-store: activePlan returns the most recently updated plan", () => {
  const { port, opened } = openedStore()
  try {
    recordDraftPlan(port, "/p", "first.md", "# one")
    recordDraftPlan(port, "/p", "second.md", "# two")
    assert.equal(activePlan(port, "/p"), "second.md")
    assert.equal(activePlan(port, "/empty"), undefined)
  } finally {
    closeDatabase(opened)
  }
})

test("plans-store: activePlan journals and reads absent on a store error", () => {
  const journal: unknown[] = []
  const port: PlansStorePort = {
    harness: "test",
    store: {
      approvalsForProject: () => {
        throw new Error("boom")
      },
    } as unknown as JournalStore,
    journal: (e) => journal.push(e),
  }
  assert.equal(activePlan(port, "/p"), undefined)
  assert.equal(journal.length, 1)
})

test("plans-store: planText reads the stored text and fails open absent", () => {
  const { port, opened } = openedStore()
  try {
    recordDraftPlan(port, "/p", "plan.md", PLAN)
    assert.equal(planText(port, "/p", "plan.md"), PLAN)
    assert.equal(planText(port, "/p", "absent.md"), null)
    assert.equal(planText(port, "/p", "../escape"), null)
  } finally {
    closeDatabase(opened)
  }
})

test("plans-store: planText journals and reads null on a store error", () => {
  const journal: unknown[] = []
  const port: PlansStorePort = {
    harness: "test",
    store: {
      approvalsForProject: () => {
        throw new Error("boom")
      },
    } as unknown as JournalStore,
    journal: (e) => journal.push(e),
  }
  assert.equal(planText(port, "/p", "plan.md"), null)
  assert.equal(journal.length, 1)
})

test("plans-store: plansSignature mirrors the scan key and fails open null", () => {
  const { port, opened } = openedStore()
  try {
    recordDraftPlan(port, "/p", "plan.md", PLAN)
    assert.equal(plansSignature(port, "/p"), createPlansScanCache(port).get("/p").key)
    const journal: unknown[] = []
    const broken: PlansStorePort = {
      harness: "test",
      store: {
        approvalsForProject: () => {
          throw new Error("boom")
        },
      } as unknown as JournalStore,
      journal: (e) => journal.push(e),
    }
    assert.equal(plansSignature(broken, "/p"), null)
    assert.equal(journal.length, 1)
  } finally {
    closeDatabase(opened)
  }
})

test("plans-store: an identical re-record keeps the row's provenance", () => {
  const { port, opened } = openedStore()
  try {
    assert.equal(recordDraftPlan(port, "/p", "plan.md", PLAN), true)
    const scope = projectScope("/p")
    const key = port.store.approvalsForProject("test", scope)[0]!.key
    // Approve with reviewer provenance, then re-record the identical plan.
    port.store.upsertApproval({
      harness: "test",
      project: scope,
      key,
      name: "plan.md",
      scheme: "spec",
      updatedAt: "2026-01-02T00:00:00.000Z",
      createdAt: "2026-01-01T00:00:00.000Z",
      plan: PLAN,
      provenance: "reviewer",
      names: [],
    })
    assert.equal(recordDraftPlan(port, "/p", "plan.md", PLAN), true)
    const r = port.store.approvalsForProject("test", scope)[0]!
    assert.equal(r.scheme, "spec", "the approval survives the re-record")
    assert.equal(r.provenance, "reviewer", "the provenance survives the re-record")
  } finally {
    closeDatabase(opened)
  }
})

test("plans-store: a re-record with new content creates a fresh draft row with no provenance", () => {
  const { port, opened } = openedStore()
  try {
    assert.equal(recordDraftPlan(port, "/p", "plan.md", PLAN), true)
    const scope = projectScope("/p")
    const key = port.store.approvalsForProject("test", scope)[0]!.key
    port.store.upsertApproval({
      harness: "test",
      project: scope,
      key,
      name: "plan.md",
      scheme: "spec",
      updatedAt: "2026-01-02T00:00:00.000Z",
      createdAt: "2026-01-01T00:00:00.000Z",
      plan: PLAN,
      provenance: "human",
      names: [],
    })
    assert.equal(recordDraftPlan(port, "/p", "plan.md", `${PLAN}edited`), true)
    const rows = port.store.approvalsForProject("test", scope)
    assert.equal(rows.length, 1, "the edited plan supersedes the old row")
    assert.equal(rows[0]!.scheme, DRAFT_SCHEME, "the new content is an unapproved draft")
    assert.equal(rows[0]!.provenance, null, "a fresh draft carries no provenance")
  } finally {
    closeDatabase(opened)
  }
})

test("plans-store: recordDraftPlan stores an extension-less name under its .md form", () => {
  const { port, opened } = openedStore()
  try {
    // A raw mention (or an out-of-plugin writer) without the extension lands
    // under the name the plan-store scan and the approval binding match.
    assert.equal(recordDraftPlan(port, "/p", "issue-601-plan-binding", PLAN), true)
    const scan = createPlansScanCache(port).get("/p")
    assert.deepEqual(scan.names, ["issue-601-plan-binding.md"])
    assert.equal(planText(port, "/p", "issue-601-plan-binding.md"), PLAN)
  } finally {
    closeDatabase(opened)
  }
})

test("plans-store: ingestMissingDraftPlan recognizes an existing row by its .md form", () => {
  const { port, opened } = openedStore()
  try {
    recordDraftPlan(port, "/p", "stored.md", PLAN)
    // The extension-less mention short-circuits against the .md row: no
    // supersede, no second row, and the stored text survives.
    assert.equal(ingestMissingDraftPlan(port, "/p", "stored", "## other"), true)
    const rows = port.store.approvalsForProject("test", projectScope("/p"))
    assert.equal(rows.length, 1)
    assert.equal(rows[0]!.plan, PLAN)
  } finally {
    closeDatabase(opened)
  }
})

test("plans-store: carriesDecomposition detects the marker", () => {
  assert.equal(carriesDecomposition("## Decomposition\n- step"), true)
  assert.equal(carriesDecomposition("no marker here"), false)
})
test("plans-store: carriesDecomposition admits the line-start H1 heading", () => {
  assert.equal(carriesDecomposition("# Decomposition\n- chunk"), true)
  assert.equal(carriesDecomposition("intro\n\n# Decomposition\t\n- chunk"), true)
  assert.equal(carriesDecomposition("prose ## Decomposition mention"), true)
  // A mid-line H1 form, or a longer heading word, admits nothing. An H3
  // heading still admits through the historical H2 substring rule (the
  // literal `## Decomposition` occurs inside it).
  assert.equal(carriesDecomposition("text # Decomposition"), false)
  assert.equal(carriesDecomposition("### Decomposition\n- chunk"), true)
  assert.equal(carriesDecomposition("# Decompositionism\n- chunk"), false)
})
test("plans-store: decompositionHeadingIndex returns the earliest heading position", () => {
  assert.equal(decompositionHeadingIndex("## Decomposition\n- a"), 0)
  assert.equal(decompositionHeadingIndex("# Decomposition\n- a"), 0)
  // Both present: the earliest wins, whichever level it is.
  assert.equal(
    decompositionHeadingIndex("intro\n# Decomposition\nmid\n\n## Decomposition\n- a"),
    "intro\n".length,
  )
  assert.equal(
    decompositionHeadingIndex("intro\n## Decomposition\nmid\n\n# Decomposition\n- a"),
    "intro\n".length,
  )
  assert.equal(decompositionHeadingIndex("neither here nor there"), -1)
  assert.equal(decompositionHeadingIndex("text # Decomposition"), -1)
})

test("plans-store: resolvePlanRowName lets the heading own the row", () => {
  const { port, opened } = openedStore()
  try {
    // A prose doc citation in the prompt ("follow AGENTS.md") never names a
    // plan row: the plan's own heading wins. An invalid candidate (a hostile
    // name) is skipped, not fatal.
    assert.equal(resolvePlanRowName(port, "/p", ["AGENTS.md"], PLAN), "progress.md")
    assert.equal(resolvePlanRowName(port, "/p", ["../escape", "AGENTS.md"], PLAN), "progress.md")
    assert.equal(resolvePlanRowName(port, "/p", [], PLAN), "progress.md")
  } finally {
    closeDatabase(opened)
  }
})

test("plans-store: resolvePlanRowName trusts a candidate that agrees with the heading", () => {
  const { port, opened } = openedStore()
  try {
    // A candidate whose normalized form equals the heading (case-insensitively)
    // is trusted, and the heading name stands.
    assert.equal(resolvePlanRowName(port, "/p", ["Progress.MD", "other.md"], PLAN), "progress.md")
  } finally {
    closeDatabase(opened)
  }
})

test("plans-store: resolvePlanRowName records a re-plan under its own heading name", () => {
  const { port, opened } = openedStore()
  try {
    recordDraftPlan(port, "/p", "stored.md", PLAN)
    // A re-plan whose new heading derives a different name records under
    // that heading name; a candidate naming the existing row never
    // redirects it, so the cited row stays byte-identical.
    const replan = "# A New Title\n\n## Decomposition\n\n- chunk-1\n"
    assert.equal(resolvePlanRowName(port, "/p", ["stored.md"], replan), "a-new-title.md")
    assert.equal(planText(port, "/p", "stored.md"), PLAN)
  } finally {
    closeDatabase(opened)
  }
})

test("plans-store: resolvePlanRowName ignores a cited row that disagrees with the heading", () => {
  const { port, opened } = openedStore()
  try {
    recordDraftPlan(port, "/p", "Plan-Store.md", PLAN)
    // The existing-row probe is gone from the heading arm: a candidate
    // naming an existing row whose spelling differs from the heading is
    // ignored, and the heading name stands (a case-variant re-plan forks a
    // new row instead of superseding the cited one).
    const other = "# Other Plan\n\n## Decomposition\n- step\n"
    assert.equal(resolvePlanRowName(port, "/p", ["plan-store.md"], other), "other-plan.md")
    assert.equal(planText(port, "/p", "Plan-Store.md"), PLAN)
  } finally {
    closeDatabase(opened)
  }
})

test("plans-store: resolvePlanRowName keeps one valid candidate for a heading-less body", () => {
  const { port, opened } = openedStore()
  try {
    const headless = `body text\n${CANONICAL_NO_DECOMPOSITION}\n`
    assert.equal(resolvePlanRowName(port, "/p", ["target.md"], headless), "target.md")
    assert.equal(resolvePlanRowName(port, "/p", ["a.md", "b.md"], headless), "")
    assert.equal(resolvePlanRowName(port, "/p", [], headless), "")
    assert.equal(resolvePlanRowName(port, "/p", ["../escape"], headless), "")
  } finally {
    closeDatabase(opened)
  }
})

test("plans-store: resolvePlanRowName never reads the store in the heading arm", () => {
  const journal: unknown[] = []
  const port: PlansStorePort = {
    harness: "test",
    store: {
      approvalsForProject: (): never => {
        throw new Error("db down")
      },
    } as unknown as PlansStorePort["store"],
    journal: (e) => journal.push(e),
  }
  // The heading-derived name owns the row without any store read, so even a
  // hostile store cannot disturb the resolution and nothing is journaled.
  assert.equal(resolvePlanRowName(port, "/p", ["stored.md"], PLAN), "progress.md")
  assert.equal(journal.length, 0, "the resolver touched no store read")
})

test("plans-store: ingestStrictDraftPlan records a fenced body under the resolved name", () => {
  const { port, opened } = openedStore()
  try {
    // The candidate agrees with the fenced body's heading, so the heading
    // name stands and the row records under it.
    const prompt = "Review objective.md:\n\n```\n# Objective\n\n## Decomposition\n- step\n```\n"
    assert.equal(ingestStrictDraftPlan(port, "/p", ["objective.md"], prompt), true)
    assert.equal(planText(port, "/p", "objective.md"), "# Objective\n\n## Decomposition\n- step\n")
  } finally {
    closeDatabase(opened)
  }
})

test("plans-store: ingestStrictDraftPlan accepts an unfenced whole text carrying the marker", () => {
  const { port, opened } = openedStore()
  try {
    // The strict shape's whole-text arm: an unfenced delivery that carries
    // `## Decomposition` is plan-shaped enough for the verdict path.
    const text = "# Whole Plan\n\n## Decomposition\n\n- step one\n"
    assert.equal(ingestStrictDraftPlan(port, "/p", [], text), true)
    assert.equal(planText(port, "/p", "whole-plan.md"), text)
  } finally {
    closeDatabase(opened)
  }
})

test("plans-store: ingestStrictDraftPlan never takes the fence-free heading arm", () => {
  const { port, opened } = openedStore()
  try {
    // A heading-only prompt is prose, not a plan: the loose ingestion arm
    // is deliberately unreachable from the verdict path.
    assert.equal(
      ingestStrictDraftPlan(port, "/p", ["supplied.md"], "Review supplied.md:\n\n# Supplied\n"),
      false,
    )
    assert.equal(planText(port, "/p", "supplied.md"), null)
  } finally {
    closeDatabase(opened)
  }
})

test("plans-store: ingestStrictDraftPlan leaves an existing row untouched", () => {
  const { port, opened } = openedStore()
  try {
    recordDraftPlan(port, "/p", "plan.md", PLAN)
    const prompt = "Review plan.md:\n\n```\n# Other\n\n## Decomposition\n- step\n```\n"
    assert.equal(ingestStrictDraftPlan(port, "/p", ["plan.md"], prompt), true)
    assert.equal(planText(port, "/p", "plan.md"), PLAN, "the row text is untouched")
  } finally {
    closeDatabase(opened)
  }
})

test("plans-store: ingestStrictDraftPlan ingests nothing without a resolvable name", () => {
  const { port, opened } = openedStore()
  try {
    // A declaration-bearing body with no heading and no candidates resolves
    // no row name, so nothing records.
    assert.equal(
      ingestStrictDraftPlan(port, "/p", [], `body\n${CANONICAL_NO_DECOMPOSITION}\n`),
      false,
    )
    assert.equal(planText(port, "/p", "body.md"), null)
  } finally {
    closeDatabase(opened)
  }
})

test("plans-store: planBodyKeys digests fenced decomposition blocks and skips plain fences", () => {
  // A fenced block carrying the marker digests to the body's spec-region
  // key; a plain fence (no marker) contributes nothing; a marker-bearing
  // whole text with no fence digests the whole text.
  const fenced = "notes\n```md\n# P\n\n## Decomposition\n\n- chunk-1\n```\n"
  const body = "# P\n\n## Decomposition\n\n- chunk-1\n"
  assert.deepEqual(planBodyKeys(fenced), [specKeyOf(body)])
  assert.deepEqual(planBodyKeys("```js\nconst x = 1\n```\n"), [])
  assert.deepEqual(planBodyKeys(`intro\n${body}`), [specKeyOf(`intro\n${body}`)])
  // A planless text yields no keys.
  assert.deepEqual(planBodyKeys("plain prose, no plan"), [])
  // Duplicate identical fences dedupe to one key.
  const twice = `\`\`\`md\n${body}\`\`\`\n\`\`\`md\n${body}\`\`\``
  assert.deepEqual(planBodyKeys(twice), [specKeyOf(body)])
})

// ── The plans-directory mirror ───────────────────────────────────────────────

test("plans-store: plansDirFor resolves the convention under the project dir", () => {
  assert.equal(plansDirFor("/repo"), path.join("/repo", ".opencode", "plans") + path.sep)
})

test("plans-store: mirrorPlanFile writes the plan body under the normalized row name", () => {
  const { port, opened } = openedStore()
  const plansDir = fs.mkdtempSync(path.join(os.tmpdir(), "plans-mirror-"))
  try {
    const result = mirrorPlanFile(port, plansDir, "fix-x", PLAN)
    assert.deepEqual(result, { written: true })
    assert.equal(fs.readFileSync(path.join(plansDir, "fix-x.md"), "utf8"), PLAN)
  } finally {
    fs.rmSync(plansDir, { recursive: true, force: true })
    closeDatabase(opened)
  }
})

test("plans-store: mirrorPlanFile creates the plans directory on first write", () => {
  const { port, opened } = openedStore()
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "plans-mirror-"))
  const plansDir = path.join(root, "nested", "plans")
  try {
    assert.deepEqual(mirrorPlanFile(port, plansDir, "fix-x.md", PLAN), { written: true })
    assert.equal(fs.readFileSync(path.join(plansDir, "fix-x.md"), "utf8"), PLAN)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
    closeDatabase(opened)
  }
})

test("plans-store: mirrorPlanFile fails open with a journaled drop on a hostile dir", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "plans-mirror-"))
  // A regular file where a path component of the plans dir belongs: the
  // mkdir fails, the drop is journaled, and nothing throws.
  fs.writeFileSync(path.join(root, "blocker"), "not a directory")
  const plansDir = path.join(root, "blocker", "plans")
  const drops: Array<Record<string, unknown>> = []
  const port: PlansStorePort = {
    harness: "test",
    store: { approvalsForProject: () => [] } as unknown as JournalStore,
    journal: (entry) => drops.push(entry),
  }
  try {
    const result = mirrorPlanFile(port, plansDir, "fix-x.md", PLAN)
    assert.equal(result.written, false)
    assert.match(String(result.error), /ENOTDIR|not a directory/i)
    assert.equal(drops.length, 1)
    assert.match(String(drops[0]!.error), /^plan-mirror: /)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("plans-store: mirrorPlanFile drops an empty name and an empty plans dir", () => {
  const drops: Array<Record<string, unknown>> = []
  const port: PlansStorePort = {
    harness: "test",
    store: { approvalsForProject: () => [] } as unknown as JournalStore,
    journal: (entry) => drops.push(entry),
  }
  assert.deepEqual(mirrorPlanFile(port, "/tmp/plans-x", "???", PLAN), {
    written: false,
    error: "no plan name",
  })
  assert.deepEqual(mirrorPlanFile(port, "", "fix-x.md", PLAN), {
    written: false,
    error: "no plans dir",
  })
  assert.deepEqual(
    drops.map((d) => d.error),
    ["plan-mirror: no plan name", "plan-mirror: no plans dir"],
  )
})

test("plans-store: mirrorPlanFile keeps the length-cap fallback name's file name", () => {
  const { port, opened } = openedStore()
  const plansDir = fs.mkdtempSync(path.join(os.tmpdir(), "plans-mirror-"))
  try {
    // A name whose `.md` form overflows the cap keeps its sanitized raw
    // form (the row-name rule's fallback), so the file name matches it.
    const raw = "a".repeat(127)
    assert.deepEqual(mirrorPlanFile(port, plansDir, raw, PLAN), { written: true })
    assert.equal(fs.readFileSync(path.join(plansDir, `${raw}.md`), "utf8"), PLAN)
  } finally {
    fs.rmSync(plansDir, { recursive: true, force: true })
    closeDatabase(opened)
  }
})
