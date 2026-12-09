/**
 * @fileoverview Anchor-sink boundary tests: the builtin session-state sink
 * over the port-backed `anchors` table (publish/verify arms, the
 * `(harness, source, epoch, sink)` dedup key with first-root-wins), the
 * git-note and commit-trailer sinks (publish/verify arms against a real
 * temp git repo), external plugin-sink resolution (valid factory, malformed
 * shapes, import failure), array selection, and weakest-trust-domain
 * reporting.
 */

import { test } from "node:test"
import assert from "node:assert/strict"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { execFileSync } from "node:child_process"

import {
  commitTrailerSink,
  gitNoteSink,
  publishRefs,
  resolveAnchorSinks,
  sessionStateSink,
  verifyAnchors,
  weakestTrustDomain,
} from "../../src/journal/anchor.ts"
import { closeDatabase, openDatabase } from "../../src/journal/db.ts"
import type { OpenedDatabase } from "../../src/journal/db.ts"
import type { AnchorRef, AnchorSink, AnchorVerdict } from "../../src/util/types.ts"
import { stubStore } from "../support/helpers.ts"
import { pathToFileURL } from "node:url"

/** Creates a temp scratch dir and project dir (a real git repo).
 *  @returns Both directories. */
function dirs(): { scratchDir: string; projectDir: string } {
  const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), "anchor-scratch-"))
  const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), "anchor-repo-"))
  execFileSync("git", ["init", "-q"], { cwd: projectDir })
  execFileSync("git", ["config", "user.email", "t@t"], { cwd: projectDir })
  execFileSync("git", ["config", "user.name", "t"], { cwd: projectDir })
  fs.writeFileSync(path.join(projectDir, "f.txt"), "x")
  execFileSync("git", ["add", "f.txt"], { cwd: projectDir })
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: projectDir })
  return { scratchDir, projectDir }
}

/** Opens a throwaway journal database for the port-backed sink tests.
 *  @returns The opened database and its temp dir. */
function openTmpStore(): { opened: OpenedDatabase; dir: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "anchor-db-"))
  return { opened: openDatabase(path.join(dir, "turnstile.db")), dir }
}

/** Cleans up one test's opened database and temp dir. */
function cleanupStore(opened: OpenedDatabase, dir: string): void {
  closeDatabase(opened)
  fs.rmSync(dir, { recursive: true, force: true })
}

/** Builds a ref for tests.
 *  @param overrides Field overrides.
 *  @returns The ref. */
function ref(overrides: Partial<AnchorRef> = {}): AnchorRef {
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

test("session-state publish records an anchor row through the port; verify reads it back", () => {
  const { opened, dir } = openTmpStore()
  try {
    const sink = sessionStateSink({
      store: opened.store,
      harness: "opencode",
      projectDir: dir,
    })
    assert.equal(sink.id, "session-state")
    assert.equal(sink.trustDomain, "host")
    sink.publish(ref({ sink: "session-state", source: "opencode/shared" }))
    const rows = opened.store.anchorsForVerify()
    assert.equal(rows.length, 1)
    assert.equal(rows[0]!.harness, "opencode")
    assert.equal(rows[0]!.source, "opencode/shared")
    assert.deepEqual(sink.verify(ref({ sink: "session-state", source: "opencode/shared" })), {
      status: "ok",
      anchoredAt: ref().ts,
    })
  } finally {
    cleanupStore(opened, dir)
  }
})

test("session-state verify reports mismatch and missing against the anchors table", () => {
  const { opened, dir } = openTmpStore()
  try {
    const sink = sessionStateSink({
      store: opened.store,
      harness: "opencode",
      projectDir: dir,
    })
    sink.publish(ref({ sink: "session-state" }))
    assert.equal(
      (sink.verify(ref({ sink: "session-state", root: "other" })) as AnchorVerdict).status,
      "mismatch",
    )
    assert.equal(
      (sink.verify(ref({ sink: "session-state", epoch: 7 })) as AnchorVerdict).status,
      "missing",
    )
    // Another harness's rows are invisible to this sink: a (source, epoch)
    // anchored only under a foreign harness key still reports missing.
    opened.store.recordAnchor({
      harness: "claude-code",
      source: "shared",
      epoch: 7,
      sink: "session-state",
      root: "root-0",
      head: "head-0",
      ts: ref().ts,
    })
    assert.equal(
      (sink.verify(ref({ sink: "session-state", epoch: 7 })) as AnchorVerdict).status,
      "missing",
      "the foreign-harness row does not satisfy this sink's ref",
    )
  } finally {
    cleanupStore(opened, dir)
  }
})

test("session-state verify with an empty store reports missing", () => {
  const { opened, dir } = openTmpStore()
  try {
    const sink = sessionStateSink({
      store: opened.store,
      harness: "opencode",
      projectDir: dir,
    })
    assert.equal((sink.verify(ref()) as AnchorVerdict).status, "missing")
  } finally {
    cleanupStore(opened, dir)
  }
})

test("the session-state sink dedups on the (harness, source, epoch, sink) key", () => {
  const { opened, dir } = openTmpStore()
  try {
    const sink = sessionStateSink({
      store: opened.store,
      harness: "opencode",
      projectDir: dir,
    })
    const published = ref({ sink: "session-state" })
    sink.publish(published)
    sink.publish(published)
    assert.equal(opened.store.anchorsForVerify().length, 1, "no duplicate anchor row")
    // Re-publishing the same key under a different root is a no-op: the
    // first anchored root survives a reforge attempt.
    sink.publish(ref({ sink: "session-state", root: "reforged" }))
    const rows = opened.store.anchorsForVerify()
    assert.equal(rows.length, 1)
    assert.equal(rows[0]!.root, "root-0")
    // A different sink id or a different epoch is a different key and lands.
    sink.publish(ref({ sink: "other-sink" }))
    sink.publish(ref({ sink: "session-state", epoch: 1 }))
    assert.equal(opened.store.anchorsForVerify().length, 3)
  } finally {
    cleanupStore(opened, dir)
  }
})

test("git-note publish stores a note and verify reads it back", () => {
  const { projectDir } = dirs()
  const sink = gitNoteSink({ projectDir })
  assert.equal(sink.id, "git-note")
  assert.equal(sink.trustDomain, "repo")
  sink.publish(ref())
  assert.deepEqual(sink.verify(ref()), { status: "ok", anchoredAt: ref().ts })
})

test("git-note verify reports mismatch, missing, and git failure", () => {
  const { projectDir } = dirs()
  const sink = gitNoteSink({ projectDir })
  sink.publish(ref())
  assert.equal((sink.verify(ref({ root: "other" })) as AnchorVerdict).status, "mismatch")
  assert.equal((sink.verify(ref({ epoch: 3 })) as AnchorVerdict).status, "missing")
  // A project dir that is not a git repo fails the list probe: missing.
  const bare = gitNoteSink({ projectDir: os.tmpdir() })
  assert.equal((bare.verify(ref()) as AnchorVerdict).status, "missing")
})

test("git-note publish throws on git failure (caller journals fail-open)", () => {
  dirs()
  const sink = gitNoteSink({ projectDir: os.tmpdir() })
  assert.throws(() => sink.publish(ref()))
})

test("commit-trailer publish records the pending ref; verify scans commit bodies", () => {
  const { projectDir } = dirs()
  const sink = commitTrailerSink({ projectDir })
  assert.equal(sink.id, "commit-trailer")
  assert.equal(sink.trustDomain, "repo")
  sink.publish(ref())
  const pending = path.join(projectDir, ".git", "turnstile", "trailer-anchors.jsonl")
  assert.ok(fs.existsSync(pending))
  // No trailer in any commit body yet: missing (corroboration-only sink).
  assert.equal((sink.verify(ref()) as AnchorVerdict).status, "missing")
  const trailer = `Turnstile-Anchor: source=shared epoch=0 root=root-0 head=head-0`
  execFileSync("git", ["commit", "-q", "--allow-empty", "-m", `landing\n\n${trailer}`], {
    cwd: projectDir,
  })
  assert.deepEqual(sink.verify(ref()), { status: "ok", anchoredAt: ref().ts })
})

test("git-note verify skips unreadable and non-JSON notes", () => {
  const { projectDir } = dirs()
  // A seam whose `show` always fails (unreadable note) and one whose note
  // body is not JSON: both notes are skipped, so the ref reports missing.
  const failingShow = gitNoteSink({ projectDir }, (_c, args) => {
    if (args.includes("show")) throw new Error("show failed")
    return "blob object\n"
  })
  assert.equal((failingShow.verify(ref()) as AnchorVerdict).status, "missing")
  const nonJson = gitNoteSink({ projectDir }, (_c, args) => {
    if (args.includes("show")) return "not json"
    return "blob object\n"
  })
  assert.equal((nonJson.verify(ref()) as AnchorVerdict).status, "missing")
})

test("commit-trailer verify reports a mismatching trailer", () => {
  const { projectDir } = dirs()
  const sink = commitTrailerSink({ projectDir })
  const trailer = `Turnstile-Anchor: source=shared epoch=0 root=evil head=head-0`
  execFileSync("git", ["commit", "-q", "--allow-empty", "-m", `landing\n\n${trailer}`], {
    cwd: projectDir,
  })
  assert.equal((sink.verify(ref()) as AnchorVerdict).status, "mismatch")
})

test("commit-trailer verify with no git repo reports missing", () => {
  dirs()
  const sink = commitTrailerSink({ projectDir: os.tmpdir() })
  assert.equal((sink.verify(ref()) as AnchorVerdict).status, "missing")
})

test("external plugin sink resolves through its default-export factory", async () => {
  const { scratchDir, projectDir } = dirs()
  const mod = path.join(scratchDir, "good-sink.mjs")
  fs.writeFileSync(
    mod,
    `export default (o) => ({
      id: "external-good",
      trustDomain: "external",
      publish() {},
      verify() { return { status: "ok", anchoredAt: "t", ...o.config } },
    })\n`,
  )
  const { sinks, warnings } = await resolveAnchorSinks(
    { plugin: pathToFileURL(mod).href, options: { tagged: true } },
    { store: stubStore(), harness: "opencode", projectDir },
  )
  assert.deepEqual(warnings, [])
  assert.equal(sinks.length, 1)
  assert.equal(sinks[0]!.id, "external-good")
  const v = await sinks[0]!.verify(ref())
  assert.deepEqual(v, { status: "ok", anchoredAt: "t", tagged: true })
})

test("malformed external sinks degrade to anchor-sink warnings", async () => {
  const { scratchDir, projectDir } = dirs()
  const write = (name: string, body: string): string => {
    const mod = path.join(scratchDir, name)
    fs.writeFileSync(mod, body)
    return pathToFileURL(mod).href
  }
  const nonFunction = write("nonfn.mjs", "export default 42\n")
  const badShape = write(
    "badshape.mjs",
    `export default () => ({ id: 1, trustDomain: "galaxy", publish: "no" })\n`,
  )
  const nullFactory = write("nullfn.mjs", "export default () => null\n")
  const throwing = write("throwing.mjs", `export default () => { throw new Error("boom") }\n`)
  const missing = pathToFileURL(path.join(scratchDir, "absent.mjs")).href
  for (const [specifier, fragment] of [
    [nonFunction, "is not a function"],
    [badShape, "malformed sink"],
    [nullFactory, "malformed sink"],
    [throwing, "factory threw"],
    [missing, "failed to import"],
  ] as const) {
    const { sinks, warnings } = await resolveAnchorSinks(
      { plugin: specifier },
      { store: stubStore(), harness: "opencode", projectDir },
    )
    assert.equal(sinks.length, 0, specifier)
    assert.equal(warnings.length, 1, specifier)
    assert.ok(warnings[0]!.startsWith("anchor-sink:"), specifier)
    assert.ok(warnings[0]!.includes(fragment), specifier)
  }
})

test("unknown builtin names and malformed selections degrade with warnings", async () => {
  const { projectDir } = dirs()
  const unknown = await resolveAnchorSinks("no-such-sink", {
    store: stubStore(),
    harness: "opencode",
    projectDir,
  })
  assert.equal(unknown.sinks.length, 0)
  assert.match(unknown.warnings[0]!, /anchor-sink: unknown builtin sink "no-such-sink"/)
  const empty = await resolveAnchorSinks([], {
    store: stubStore(),
    harness: "opencode",
    projectDir,
  })
  assert.equal(empty.sinks.length, 0)
  assert.deepEqual(empty.warnings, [])
})

test("array selection resolves every element in order", async () => {
  const { opened, dir } = openTmpStore()
  try {
    const { projectDir } = dirs()
    const { sinks, warnings } = await resolveAnchorSinks(
      ["session-state", "git-note", "commit-trailer"],
      { store: opened.store, harness: "opencode", projectDir },
    )
    assert.deepEqual(warnings, [])
    assert.deepEqual(
      sinks.map((s) => s.id),
      ["session-state", "git-note", "commit-trailer"],
    )
  } finally {
    cleanupStore(opened, dir)
  }
})

test("publishRefs fans out to all sinks and collects rejections as strings", async () => {
  const { opened, dir } = openTmpStore()
  try {
    const { projectDir } = dirs()
    const good = sessionStateSink({
      store: opened.store,
      harness: "opencode",
      projectDir,
    })
    const bad: AnchorSink = {
      id: "bad",
      trustDomain: "external",
      publish() {
        throw new Error("nope")
      },
      verify() {
        return { status: "missing", detail: "d" }
      },
    }
    const published = ref({ sink: "session-state" })
    const errors = await publishRefs([good, bad], [published])
    assert.equal(errors.length, 1)
    assert.equal(errors[0]!.sink, "bad")
    assert.match(errors[0]!.error, /nope/)
    // The port-backed sink recorded its ref (the file-content assertions of
    // the deleted file sink died with it).
    const rows = opened.store.anchorsForVerify()
    assert.equal(rows.length, 1)
    assert.equal(rows[0]!.sink, "session-state")
    assert.equal(rows[0]!.root, published.root)
  } finally {
    cleanupStore(opened, dir)
  }
})

test("verifyAnchors intersects sinks and reports the weakest vouching domain", async () => {
  const { opened, dir } = openTmpStore()
  try {
    const { projectDir } = dirs()
    const host = sessionStateSink({
      store: opened.store,
      harness: "opencode",
      projectDir,
    })
    const repo = gitNoteSink({ projectDir })
    const anchored = ref()
    const unanchored = ref({ epoch: 9 })
    await publishRefs([host, repo], [anchored])
    const { verdicts, weakest } = await verifyAnchors([host, repo], [anchored, unanchored])
    assert.equal(verdicts.length, 4)
    assert.equal(weakest[0]!.domain, "host")
    assert.equal(weakest[1]!.domain, null)
  } finally {
    cleanupStore(opened, dir)
  }
})

test("verifyAnchors records a throwing sink as an error verdict, not a missing anchor", async () => {
  const broken: AnchorSink = {
    id: "broken",
    trustDomain: "external",
    publish() {},
    verify() {
      throw new Error("storage offline")
    },
  }
  const r = ref()
  const { verdicts, weakest } = await verifyAnchors([broken], [r])
  assert.equal(verdicts.length, 1)
  assert.equal(verdicts[0]!.verdict.status, "mismatch")
  assert.match(String(verdicts[0]!.verdict.detail), /sink broken verify failed: .*storage offline/)
  assert.equal(weakest[0]!.domain, null)
})

test("weakestTrustDomain picks the weakest domain among ok verdicts", () => {
  const r = ref()
  const verdicts = [
    { ref: r, sink: "a", verdict: { status: "ok" as const, anchoredAt: "t" } },
    { ref: r, sink: "b", verdict: { status: "ok" as const, anchoredAt: "t" } },
  ]
  const domains = new Map([
    ["a", "external" as const],
    ["b", "repo" as const],
  ])
  assert.equal(weakestTrustDomain(verdicts, domains, r), "repo")
  assert.equal(weakestTrustDomain([], domains, r), null)
})
