/**
 * @fileoverview Evidence-tracker unit tests: observe/has/clear semantics,
 * exit-code and pattern gating, child→parent attribution with lazy re-key,
 * the windowed has (task-window lower bound) and snapshot (pure-read
 * diagnostic view), LRU eviction beyond maxSessions, the invalid-pattern
 * fallback, and the replay-fed restoreHit ingestion (journaled hit
 * timestamps, no token extraction). Pure against an injected parent resolver
 * (no host, no journal).
 */

import { test } from "node:test"
import assert from "node:assert/strict"

import { DEFAULT_EVIDENCE_PATTERN } from "../../src/config/config.ts"
import { createEvidenceTracker } from "../../src/policy/evidence.ts"
import { isEvidenceObservation } from "../../src/policy/evidence-hits.ts"
import { defaultConfig } from "../../src/config/config.ts"

/** A pass-through parent resolver: every raw session resolves to itself. */
const identityParent = (raw: string): string => raw

/** A resolver mapping the recorded children to a shared parent p1. */
function parentOfP1(): (raw: string) => string {
  const edges = new Map<string, string>([
    ["c1", "p1"],
    ["c2", "p1"],
  ])
  return (raw: string): string => edges.get(raw) ?? raw
}

/** A fresh default config (XDG untouched; nothing writes to the real env). */
function cfg(overrides: Record<string, unknown> = {}): ReturnType<typeof defaultConfig> {
  return defaultConfig(overrides as Record<string, string | undefined>) as ReturnType<
    typeof defaultConfig
  >
}

/** observe records only exit-0 commands matching the evidence pattern. */
test("evidence.observe records exit-0 test commands and ignores others", () => {
  const t = createEvidenceTracker(cfg(), identityParent)
  assert.equal(t.observe("c1", "npm test", 0), true)
  assert.equal(t.observe("c1", "node --test", 0), true)
  assert.equal(t.observe("c1", "echo hi", 0), false)
  assert.equal(t.observe("c1", "npm test", 1), false)
  assert.equal(t.observe("c1", "npm test", undefined), false)
  assert.equal(t.observe("", "npm test", 0), false)
})

/** has(sid) is true once a matching exit-0 hit is observed under sid. */
test("evidence.has reflects a direct hit", () => {
  const t = createEvidenceTracker(cfg(), identityParent)
  assert.equal(t.has("c1"), false)
  t.observe("c1", "pnpm test", 0)
  assert.equal(t.has("c1"), true)
})

/** a non-zero exit and a non-matching command never count, alone or combined. */
test("evidence never counts a non-zero exit or a non-matching command", () => {
  const t = createEvidenceTracker(cfg(), identityParent)
  t.observe("c1", "ls -la", 1)
  assert.equal(t.has("c1"), false)
  t.observe("c1", "git status", 0)
  assert.equal(t.has("c1"), false)
})

/** clear drops the parent bucket and every child whose edge resolves to it. */
test("evidence.clear drops the parent bucket and its children", () => {
  const t = createEvidenceTracker(cfg(), parentOfP1())
  t.observe("c1", "pytest", 0)
  t.observe("c2", "pytest", 0)
  assert.equal(t.has("p1"), true)
  t.clear("p1")
  assert.equal(t.has("p1"), false)
})

/** (lazy re-key) a child's hit resolves to the parent once its edge exists:
 *  observe under the child, has(parent) promotes the bucket to the parent. */
test("evidence.has attributes a child hit to the parent and re-keys it", () => {
  const edges = new Map<string, string>([["c1", "p1"]])
  const parentOf = (raw: string): string => edges.get(raw) ?? raw
  const t = createEvidenceTracker(cfg(), parentOf)
  t.observe("c1", "go test", 0)
  assert.equal(t.has("p1"), true)
  // Re-keyed: a direct has(p1) still finds the bucket now under p1.
  assert.equal(t.has("p1"), true)
})

/** LRU eviction beyond maxSessions evicts the oldest bucket only. */
test("evidence evicts the least-recently-used bucket beyond maxSessions", () => {
  const t = createEvidenceTracker({ ...cfg(), maxSessions: 2 }, identityParent)
  t.observe("a", "npm test", 0) // oldest
  t.observe("b", "npm test", 0)
  t.observe("c", "npm test", 0) // evicts a
  assert.equal(t.has("a"), false)
  assert.equal(t.has("b"), true)
  assert.equal(t.has("c"), true)
})

/** The per-session ring trims to the last MAX_HITS_PER_SESSION hits. */
test("evidence trims the per-session hit ring to the cap", () => {
  const t = createEvidenceTracker(cfg(), identityParent)
  for (let i = 0; i < 12; i++) assert.equal(t.observe("c1", "npm test", 0), true)
  assert.equal(t.has("c1"), true)
})

/** A zero maxSessions cap evicts every hit immediately. */
test("a zero maxSessions cap evicts every recorded hit", () => {
  const t = createEvidenceTracker({ ...cfg(), maxSessions: 0 }, identityParent)
  t.observe("a", "npm test", 0)
  assert.equal(t.has("a"), false)
})

/** clear("") and clear of an unknown parent are safe no-ops. */
test("evidence.clear no-ops on an empty id and tolerates children of others", () => {
  const t = createEvidenceTracker(cfg(), parentOfP1())
  t.clear("")
  t.observe("c1", "pytest", 0)
  t.clear("other-parent")
  assert.equal(t.has("p1"), true)
})

/** a bad evidencePattern journals the fallback once and still matches both
 *  `npm test` and `npm run ci` via the default fallback pattern. */
test("evidence falls back to the default pattern on a bad evidencePattern", () => {
  const entries: Array<Record<string, unknown>> = []
  const t = createEvidenceTracker({ ...cfg(), evidencePattern: "(" }, identityParent, {
    journal: (entry: Record<string, unknown>): void => {
      entries.push(entry)
    },
  })
  assert.equal(entries.length, 1)
  const first = entries[0] as Record<string, unknown>
  assert.equal(first.type, "error")
  assert.match(String(first.error), /evidencePattern/)
  assert.equal(t.has("c1"), false)
  t.observe("c1", "npm test", 0)
  t.observe("c1", "npm run ci", 0)
  assert.equal(t.has("c1"), true)
})

/** The windowed has excludes a bucket whose latest hit predates the window
 *  and includes a same-millisecond-boundary hit (inclusive join). */
test("evidence.has with a task window bounds by the latest hit (inclusive)", () => {
  const t = createEvidenceTracker(cfg(), identityParent)
  t.observe("c1", "npm test", 0)
  const last = t.snapshot()[0]!.last
  assert.equal(t.has("c1", last), true, "same-millisecond boundary is inclusive")
  assert.equal(t.has("c1", last + 1), false, "a predating hit is outside the window")
  // The un-windowed check is unaffected by the windowed miss.
  assert.equal(t.has("c1"), true)
})

/** A post-window write/edit touch does not re-qualify a pre-window exit-0
 *  hit: the windowed `has` bounds on the hit timestamp, not the touch
 *  timestamp, while the touched set stays readable in the same window. */
test("evidence.has with a task window ignores a post-window touch of a pre-window hit", async () => {
  const t = createEvidenceTracker(cfg(), identityParent)
  t.observe("p1", "npm test", 0)
  const hitLast = t.snapshot()[0]!.last
  // A distinct-millisecond gap so the touch is strictly after the window.
  await new Promise((resolve) => setTimeout(resolve, 10))
  t.touched("p1", "src/a.ts")
  const since = hitLast + 1
  assert.equal(t.has("p1", since), false, "the touch cannot re-qualify the pre-window hit")
  assert.deepEqual(t.testFiles("p1", since), [], "test files window on the hit timestamp too")
  assert.deepEqual(
    t.touchedFiles("p1", since),
    ["src/a.ts"],
    "the touched set still windows on the touch timestamp",
  )
})

/** A windowed miss does not re-key: the child bucket stays under the child,
 *  and a later qualifying call still re-keys it (laziness preserved). */
test("evidence.has with a task window keeps a filtered-out child keyed under the child", () => {
  const edges = new Map<string, string>([["c1", "p1"]])
  const parentOf = (raw: string): string => edges.get(raw) ?? raw
  const t = createEvidenceTracker(cfg(), parentOf)
  t.observe("c1", "npm test", 0)
  const last = t.snapshot()[0]!.last
  assert.equal(t.has("p1", last + 1), false, "out-of-window: no attribution")
  assert.deepEqual(
    t.snapshot().map((e) => e.session),
    ["c1"],
    "no re-key on a miss",
  )
  assert.equal(t.has("p1", last), true, "a later in-window call re-keys")
  assert.deepEqual(
    t.snapshot().map((e) => e.session),
    ["p1"],
  )
})

/** A stale direct bucket does not hide an in-window child hit: the windowed
 *  check falls through to the child scan, and a window beyond every hit
 *  still reports false. */
test("evidence.has with a task window falls through a stale direct bucket to an in-window child", async () => {
  const edges = new Map<string, string>([["c1", "p1"]])
  const parentOf = (raw: string): string => edges.get(raw) ?? raw
  const t = createEvidenceTracker(cfg(), parentOf)
  t.observe("p1", "npm test", 0)
  const staleLast = t.snapshot().find((e) => e.session === "p1")!.last
  // A distinct-millisecond gap so the child's hit is strictly later.
  await new Promise((resolve) => setTimeout(resolve, 10))
  t.observe("c1", "npm test", 0)
  assert.equal(t.has("p1", staleLast + 1), true, "the in-window child qualifies")
  const childLast = t.snapshot().find((e) => e.session === "p1")!.last
  assert.equal(t.has("p1", childLast + 1), false, "a window beyond every hit is false")
})

/** snapshot returns copies (mutations never reach the tracker) and includes
 *  every tracked session with its latest timestamp. */
test("evidence.snapshot copies every tracked session with its latest timestamp", () => {
  const t = createEvidenceTracker(cfg(), identityParent)
  t.observe("a", "npm test", 0)
  t.observe("b", "pytest", 0)
  const view = t.snapshot()
  assert.deepEqual([...view].map((e) => e.session).sort(), ["a", "b"])
  for (const e of view) assert.equal(typeof e.last, "number")
  view.push({ session: "ghost", last: 0 })
  view[0]!.last = 0
  assert.equal(t.snapshot().length, 2, "mutating the view never touches the tracker")
  assert.equal(t.has("ghost"), false)
})

/** snapshot is a pure read: the eviction order after a snapshot matches a
 *  control tracker that never called one (no LRU promotion). */
test("evidence.snapshot is a pure read that leaves the eviction order unchanged", () => {
  const t = createEvidenceTracker({ ...cfg(), maxSessions: 2 }, identityParent)
  const control = createEvidenceTracker({ ...cfg(), maxSessions: 2 }, identityParent)
  t.observe("a", "npm test", 0)
  control.observe("a", "npm test", 0)
  t.observe("b", "npm test", 0)
  control.observe("b", "npm test", 0)
  t.snapshot()
  t.observe("c", "npm test", 0)
  control.observe("c", "npm test", 0)
  assert.equal(t.has("a"), false, "the oldest bucket evicted as in the control")
  assert.equal(t.has("b"), true)
  assert.equal(t.has("c"), true)
  assert.equal(control.has("a"), false)
  assert.equal(control.has("b"), true)
})

/** the default pattern matches the repo-relevant JS and non-JS runners, the
 *  `npm run ci` verification chain and its colon legs, and flag-interpolated
 *  `node --test` invocations (the subsumption probe locks that the bare
 *  `node --test` substring still matches `npx node --test` without a dedicated
 *  npx alternative). */
test("default evidence pattern matches npm test, npm run ci, and flag-interpolated node --test", () => {
  const t = createEvidenceTracker(cfg(), identityParent)
  assert.equal(t.observe("c1", "npm test", 0), true)
  assert.equal(t.observe("c2", "python -m pytest", 0), true)
  assert.equal(t.observe("c1", "npm run ci", 0), true)
  assert.equal(t.observe("c1", "npm run ci:host", 0), true)
  assert.equal(t.observe("c1", "npm run ci:installed", 0), true)
  assert.equal(t.observe("c1", "npm run test", 0), true)
  assert.equal(t.observe("c1", "node --test", 0), true)
  assert.equal(t.observe("c1", "node --experimental-strip-types --test t.ts", 0), true)
  assert.equal(
    t.observe(
      "c1",
      "npx --no-install node --experimental-strip-types --test tests/injection.test.ts",
      0,
    ),
    true,
  )
  // Subsumption: matches via its `node --test` substring, not an npx alternative.
  assert.equal(t.observe("c1", "npx node --test", 0), true)
  assert.equal(
    DEFAULT_EVIDENCE_PATTERN,
    "\\b(npm\\s+(run\\s+)?test|npm\\s+run\\s+ci|pnpm\\s+test|yarn\\s+test|bun\\s+test|deno\\s+test|node\\s+(?:--[\\w=-]+\\s+)*--test|pytest|make\\s+test(\\s|$)|go\\s+test|cargo\\s+test)\\b",
  )
})

/** the default pattern stays conservative: script names that merely start like
 *  the chain, non-test npm scripts, a script-path argument before `--test`,
 *  and ordinary shell noise all miss. */
test("default evidence pattern rejects near-miss script names and non-test commands", () => {
  const t = createEvidenceTracker(cfg(), identityParent)
  assert.equal(t.observe("c1", "npm run lint", 0), false)
  assert.equal(t.observe("c1", "npm run clean", 0), false)
  assert.equal(t.observe("c1", "npm run citation", 0), false)
  assert.equal(t.observe("c1", "node server.js --test", 0), false)
  assert.equal(t.observe("c1", "ls -la", 0), false)
})

/** touched records a change-set path with no exit/pattern gate, and
 *  touchedFiles correlates it windowed like has. */
test("evidence.touched records without a gate and touchedFiles correlates it", () => {
  const t = createEvidenceTracker(cfg(), identityParent)
  t.touched("p1", "/repo/src/a.ts")
  assert.deepEqual(t.touchedFiles("p1"), ["/repo/src/a.ts"])
  // A touched-only bucket never counts as test-execution evidence, and its
  // snapshot hit timestamp stays 0 (the touch has its own timestamp).
  assert.equal(t.has("p1"), false)
  assert.equal(t.snapshot()[0]!.last, 0)
  // Windowed on the touch timestamp: a bound beyond the touch excludes it.
  assert.deepEqual(t.touchedFiles("p1", Date.now() + 1), [])
  assert.deepEqual(t.touchedFiles("p1", 0), ["/repo/src/a.ts"])
})

/** A child's touched paths and test files promote to the parent (re-key),
 *  mirroring the has attribution. */
test("evidence attributes a child's touched paths and test files to the parent", () => {
  const edges = new Map<string, string>([["c1", "p1"]])
  const parentOf = (raw: string): string => edges.get(raw) ?? raw
  const t = createEvidenceTracker(cfg(), parentOf)
  t.observe("c1", "npm test", 0, "ok tests/a.test.ts")
  t.touched("c1", "src/a.ts")
  assert.deepEqual(t.testFiles("p1"), ["tests/a.test.ts"])
  assert.deepEqual(t.touchedFiles("p1"), ["src/a.ts"])
  // Re-keyed: the child bucket now lives under the parent.
  assert.deepEqual(
    t.snapshot().map((e) => e.session),
    ["p1"],
  )
})

/** Promotion merges instead of replacing: a touchedFiles read whose parent
 *  bucket fails only on lastTouch must not destroy the parent's hit-side
 *  evidence (has stays true for the in-window parent hit), and the mirror
 *  has/testFiles read must not destroy the parent's touched set. Both reads
 *  follow the parseMarkersBody order: touchedFiles before has. */
test("evidence promotion merges parent and child buckets across window fields", () => {
  const t = createEvidenceTracker(cfg(), parentOfP1())
  // The window bound is taken before the records: a bound taken after the
  // parent hit races the wall clock (a 1ms tick makes the hit out-of-window
  // and the assertion vacuous), which is a CI-only flake.
  const since = Date.now()
  // Parent hit (in-window) + child touch: the touchedFiles read promotes the
  // child on lastTouch; the parent's hit evidence must survive the merge.
  t.observe("p1", "npm test", 0, "ok tests/a.test.ts")
  t.touched("c1", "src/a.ts")
  assert.deepEqual(t.touchedFiles("p1", since), ["src/a.ts"])
  assert.equal(t.has("p1", since), true, "parent hit survives the child promotion")
  assert.deepEqual(t.testFiles("p1", since), ["tests/a.test.ts"])
  assert.deepEqual(
    t.snapshot().map((e) => e.session),
    ["p1"],
  )

  // Mirror: parent touch-only + child hit. The has read promotes the child
  // on last; the parent's touched set must survive the merge.
  const t2 = createEvidenceTracker(cfg(), parentOfP1())
  const since2 = Date.now()
  t2.touched("p1", "src/b.ts")
  t2.observe("c1", "npm test", 0, "ok tests/b.test.ts")
  assert.equal(t2.has("p1", since2), true)
  assert.deepEqual(t2.testFiles("p1", since2), ["tests/b.test.ts"])
  assert.deepEqual(
    t2.touchedFiles("p1", since2),
    ["src/b.ts"],
    "parent touched set survives the child promotion",
  )
})

/** The stdout is scanned and discarded: only the extracted tokens are
 *  retained (redaction contract). */
test("evidence never retains the stdout, only extracted test-file tokens", () => {
  const t = createEvidenceTracker(cfg(), identityParent)
  const secret = "SUPER-SECRET-STDOUT-VALUE"
  t.observe("p1", "npm test", 0, `ok tests/a.test.ts\n${secret}`)
  const dumped = JSON.stringify(t.snapshot()) + JSON.stringify(t.testFiles("p1"))
  assert.ok(!dumped.includes(secret))
  assert.deepEqual(t.testFiles("p1"), ["tests/a.test.ts"])
})

/** The per-bucket path sets cap at 32 entries, newest-wins, deduped. */
test("evidence caps the touched set at 32 deduped newest-wins entries", async () => {
  const { MAX_PATHS_PER_BUCKET } = await import("../../src/policy/evidence-hits.ts")
  const t = createEvidenceTracker(cfg(), identityParent)
  for (let i = 0; i < MAX_PATHS_PER_BUCKET + 5; i++) t.touched("p1", `/repo/f${i}.ts`)
  t.touched("p1", "/repo/f20.ts") // re-touch of a live path moves it to the end
  const files = t.touchedFiles("p1")
  assert.equal(files.length, MAX_PATHS_PER_BUCKET)
  assert.equal(files[files.length - 1], "/repo/f20.ts", "re-seen path moved to the end")
  assert.equal(files.includes("/repo/f4.ts"), false, "oldest dropped by the cap")
})

/** observe with a stdout window extracts test files from the command line
 *  and the stdout union. */
test("evidence.observe extracts test files from the command line and stdout", () => {
  const t = createEvidenceTracker(cfg(), identityParent)
  t.observe("p1", "node --test tests/cli.test.ts", 0, "ok src/unit.test.ts")
  assert.deepEqual(t.testFiles("p1").sort(), ["src/unit.test.ts", "tests/cli.test.ts"])
})

/** An invalid configured testOverlapTestFilePattern is dropped with a
 *  journaled error; the valid ones still apply. */
test("evidence drops an invalid testOverlapTestFilePattern with a journaled error", () => {
  const entries: Array<Record<string, unknown>> = []
  const t = createEvidenceTracker(
    { ...cfg(), testOverlapTestFilePattern: ["(", "\\.test\\.ts$"] },
    identityParent,
    {
      journal: (entry: Record<string, unknown>): void => {
        entries.push(entry)
      },
    },
  )
  assert.equal(entries.length, 1)
  assert.match(String(entries[0]!.error), /testOverlapTestFilePattern/)
  t.observe("p1", "npm test", 0, "ok ./a.test.ts")
  assert.deepEqual(t.testFiles("p1"), ["./a.test.ts"])
})

/** An entirely invalid list falls back to the cross-ecosystem defaults. */
test("evidence falls back to the default test-file patterns when every source is invalid", () => {
  const entries: Array<Record<string, unknown>> = []
  const t = createEvidenceTracker(
    { ...cfg(), testOverlapTestFilePattern: ["(", ")"] },
    identityParent,
    {
      journal: (entry: Record<string, unknown>): void => {
        entries.push(entry)
      },
    },
  )
  assert.equal(entries.length, 3) // two per-pattern drops + the fallback row
  assert.match(String(entries[2]!.error), /using defaults/)
  t.observe("p1", "pytest", 0, "ok tests/test_foo.py")
  assert.deepEqual(t.testFiles("p1"), ["tests/test_foo.py"])
})

/** An explicitly empty pattern list is honored: no test files are ever
 *  extracted (the overlap rule then skips). */
test("an explicitly empty testOverlapTestFilePattern extracts nothing", () => {
  const t = createEvidenceTracker({ ...cfg(), testOverlapTestFilePattern: [] }, identityParent)
  t.observe("p1", "npm test", 0, "ok tests/a.test.ts")
  assert.deepEqual(t.testFiles("p1"), [])
})

/** touched ignores an empty session id or path (no bucket is created), and
 *  the set readers degrade to empty on an empty id. */
test("evidence.touched no-ops on an empty id or path", () => {
  const t = createEvidenceTracker(cfg(), identityParent)
  t.touched("", "/repo/a.ts")
  t.touched("p1", "")
  assert.deepEqual(t.snapshot(), [])
  assert.deepEqual(t.touchedFiles("p1"), [])
  assert.equal(t.has(""), false)
  assert.deepEqual(t.testFiles(""), [])
  assert.deepEqual(t.touchedFiles(""), [])
})

/** observe tolerates a nullish command (matched against the empty string). */
test("evidence.observe treats a nullish command as the empty string", () => {
  const t = createEvidenceTracker(cfg(), identityParent)
  assert.equal(t.observe("p1", undefined, 0), false)
  assert.equal(t.has("p1"), false)
})

/** The shared gate treats a nullish command as the empty string, so a
 *  producer passing a raw (non-string) command never throws and never matches. */
test("isEvidenceObservation treats a nullish command as the empty string", () => {
  const pattern = new RegExp(DEFAULT_EVIDENCE_PATTERN, "i")
  assert.equal(isEvidenceObservation(pattern, undefined, 0), false)
  assert.equal(isEvidenceObservation(pattern, null, 0), false)
  assert.equal(isEvidenceObservation(pattern, "npm test", 0), true)
})

/** restoreHit re-arms a replayed exit-0 hit with its journaled timestamp: the
 *  parent attributes the child hit through its edge, and the restored bucket
 *  carries no test-file tokens (tokens were never journaled). */
test("evidence.restoreHit re-arms a replayed exit-0 hit with its journaled timestamp", () => {
  const t = createEvidenceTracker(cfg(), parentOfP1())
  t.restoreHit("c1", 1234)
  assert.equal(t.has("p1"), true, "the restored child hit attributes to the parent")
  assert.deepEqual(t.testFiles("p1"), [], "tokens were never journaled, so none restore")
  assert.deepEqual(t.touchedFiles("p1"), [])
  // Re-keyed by the has read: the bucket now lives under the parent with the
  // journaled timestamp.
  assert.deepEqual(t.snapshot(), [{ session: "p1", last: 1234 }])
})

/** restoreHit no-ops on an empty session id (no bucket is created). */
test("evidence.restoreHit no-ops on an empty id", () => {
  const t = createEvidenceTracker(cfg(), identityParent)
  t.restoreHit("", 1234)
  assert.deepEqual(t.snapshot(), [])
  assert.equal(t.has(""), false)
})

/** restoreHit keeps the max timestamp: an older replayed row never rolls the
 *  bucket's latest hit backward, a newer one advances it. */
test("evidence.restoreHit keeps the max of the existing and journaled timestamps", () => {
  const t = createEvidenceTracker(cfg(), identityParent)
  t.restoreHit("p1", 100)
  t.restoreHit("p1", 50)
  assert.equal(t.snapshot()[0]!.last, 100, "an older row never rolls the hit backward")
  t.restoreHit("p1", 200)
  assert.equal(t.snapshot()[0]!.last, 200, "a newer row advances the hit")
  assert.equal(t.has("p1"), true)
})

/** restoreHit sets hadHit on a touched-only bucket: the touch survives and
 *  the bucket starts counting as test-execution evidence. */
test("evidence.restoreHit re-arms a touched-only bucket without losing the touch", () => {
  const t = createEvidenceTracker(cfg(), identityParent)
  t.touched("p1", "src/a.ts")
  assert.equal(t.has("p1"), false, "a touch alone is not execution evidence")
  t.restoreHit("p1", 1234)
  assert.equal(t.has("p1"), true)
  assert.deepEqual(t.touchedFiles("p1"), ["src/a.ts"], "the touched set survives the restore")
})

/** restoreHit honors the LRU session cap like observe. */
test("evidence.restoreHit evicts the least-recently-used bucket beyond maxSessions", () => {
  const t = createEvidenceTracker({ ...cfg(), maxSessions: 2 }, identityParent)
  t.restoreHit("a", 1)
  t.restoreHit("b", 1)
  t.restoreHit("c", 1)
  assert.equal(t.has("a"), false)
  assert.equal(t.has("b"), true)
  assert.equal(t.has("c"), true)
})
