/**
 * @fileoverview Test helpers: fake OpenCode host, temp directories, and
 * journal/trace readers. All tests inject config with a temp `metricsDir`,
 * so no test writes to the real metrics directory.
 */

import * as fs from "node:fs"
import assert from "node:assert/strict"
import * as os from "node:os"
import * as path from "node:path"
import { DatabaseSync } from "node:sqlite"
import type { TestContext } from "node:test"
import { defaultConfig, mergeConfig } from "../../src/config/config.ts"
import { orchestratorPolicyFor } from "../../src/policy/policy.ts"
import { createLedgerForConfig, type GateLedger } from "../../src/state/ledger.ts"
import { createJournalerForConfig, type Journaler } from "../../src/journal/journal.ts"
import { closeDatabase, openDatabase } from "../../src/journal/db.ts"
import { projectScope } from "../../src/journal/project-scope.mjs"
import {
  planNameFromHeading,
  recordDraftPlan,
  type PlansStorePort,
} from "../../src/gates/plans-store.ts"
import type { JournalStore } from "../../src/journal/store.ts"
import { canonicalJson, merkleRoot, recordHash } from "../../src/journal/chain.ts"
import type { AnchorRef } from "../../src/util/types.ts"
import type { Host } from "../../src/util/types.ts"

// Fake-host payloads are intentionally loose (typed `any`); assertions
// check concrete shapes.

/** A fake OpenCode v2 host that records hook callbacks by name. */
export interface FakeHost {
  host: Host
  /** Tool hook callbacks keyed by hook name (`execute.before`, …). */
  toolHooks: Record<string, (event: any) => Promise<void> | void>
  /** Session hook callbacks keyed by hook name (`prompt`, …). */
  sessionHooks: Record<string, (input: any) => Promise<void> | void>
  /** Permission hook callbacks keyed by hook name (`evaluate`, …). */
  permissionHooks: Record<string, (event: any) => unknown | Promise<unknown>>
  /**
   * Pushes a stream event to the host's `event.subscribe` consumer.
   * Resolves when the consumer has finished handling the event (or the
   * stream is aborted), so awaiting it orders the test deterministically
   * behind the handler; an un-awaited call remains valid when the test
   * does not need that ordering.
   */
  pushEvent: (event: { type: string; data?: unknown; properties?: unknown }) => Promise<void>
  /** Recorded toast calls (`tui.toast.show`), in delivery order. */
  toasts: Array<{ message: string; variant?: string }>
  /** Recorded `session.prompt` calls, in delivery order. */
  sessionPrompts: Array<{ sessionID: string; text: string }>
}

/** A promise with externally held settlement controls. */
export interface Deferred<T = undefined> {
  /** The promise that the controls settle. */
  promise: Promise<T>
  /** Settles the promise with a value. */
  resolve: (value: T) => void
  /** Rejects the promise with a reason. */
  reject: (reason?: unknown) => void
}

/**
 * Creates a promise the caller can settle from outside — used to park a
 * plugin await on a controllable lookup (e.g. `session.get`) and release it
 * at a chosen point, such as after a dispose. The Promise executor runs
 * synchronously in the constructor, so the controls are assigned before the
 * returned object exists: no definite-assignment marker is needed and the
 * module stays erasable TypeScript.
 * @returns The promise plus its resolve/reject controls.
 */
export function createDeferred<T = undefined>(): Deferred<T> {
  const controls: { resolve?: (value: T) => void; reject?: (reason?: unknown) => void } = {}
  const promise = new Promise<T>((res, rej) => {
    controls.resolve = res
    controls.reject = rej
  })
  return {
    promise,
    resolve: (value: T): void => {
      controls.resolve?.(value)
    },
    reject: (reason?: unknown): void => {
      controls.reject?.(reason)
    },
  }
}

/** A queued bus event plus the boundary that resolves its pusher's promise. */
type BusEvent = { event: any; drain: () => void }

/**
 * Creates a push-based async-iterable event bus backing a fake host's
 * `event.subscribe`. The iterable ends when the subscriber's abort signal
 * fires (the plugin's dispose path), mirroring the real host stream.
 *
 * Each pushed event carries a drain boundary: the promise `push` returns
 * resolves once the consumer has finished handling the event. The consumer
 * awaits each handler before its next `next()` call, and the iterator
 * resolves the previous event's boundary at the top of that call, so the
 * boundary is a precise "handler complete" signal. Any still-pending
 * boundary also resolves when the stream is aborted, so a late push can
 * never hang a disposed test.
 * @returns The push function and the subscribe factory.
 */
function makeEventBus(): {
  push: (event: any) => Promise<void>
  subscribe: (options?: { signal?: AbortSignal }) => AsyncIterable<any>
} {
  const queue: BusEvent[] = []
  const pending: BusEvent[] = []
  let notify: (() => void) | null = null
  let current: BusEvent | null = null
  let aborted = false
  const push = (event: any): Promise<void> => {
    if (aborted) return Promise.resolve()
    const entry: BusEvent = { event, drain: (): void => {} }
    const drained = new Promise<void>((resolve) => {
      entry.drain = (): void => {
        const i = pending.indexOf(entry)
        if (i !== -1) pending.splice(i, 1)
        resolve()
      }
    })
    pending.push(entry)
    queue.push(entry)
    const n = notify
    notify = null
    n?.()
    return drained
  }
  const subscribe = (options?: { signal?: AbortSignal }): AsyncIterable<any> => ({
    [Symbol.asyncIterator](): AsyncIterator<any> {
      const signal = options?.signal
      const onAbort = (): void => {
        aborted = true
        for (const entry of pending.splice(0)) entry.drain()
        const n = notify
        notify = null
        n?.()
      }
      signal?.addEventListener("abort", onAbort, { once: true })
      return {
        next: async (): Promise<IteratorResult<any>> => {
          for (;;) {
            // The consumer only calls next() after the previous handler has
            // completed, so the previous event is drained here.
            if (current) {
              current.drain()
              current = null
            }
            if (signal?.aborted) {
              signal.removeEventListener("abort", onAbort)
              return { done: true, value: undefined }
            }
            const entry = queue.shift()
            if (entry) {
              current = entry
              return { done: false, value: entry.event }
            }
            await new Promise<void>((resolve) => {
              notify = resolve
            })
          }
        },
      }
    },
  })
  return { push, subscribe }
}

/**
 * Creates a fake host whose `tool.hook`/`session.hook` store callbacks and
 * whose `event.subscribe` yields pushed events.
 * @param opts Optional host behavior: `sessionGet` delegates `session.get`
 *     to a caller-controlled function (checked first — a controllable
 *     lookup window); `sessionRecords` backs the `session.get` API with a
 *     session-ID → record map; `throwingGet` makes `session.get` reject
 *     (models a record not yet visible).
 * @returns The host plus the recorded callback tables and event pusher.
 */
export function makeFakeHost(opts?: {
  /** When set, `session.get` delegates to this function (checked first). */
  sessionGet?: (input: { sessionID: string }) => Promise<any>
  sessionRecords?: Map<string, any>
  /** When set, `session.get` rejects (models a record not yet visible). */
  throwingGet?: boolean
  /**
   * Whether the fake host exposes the `permission` surface (default true: a
   * full v2.0.27 host passes the evaluate callback). Set false to model the
   * degraded host without the permission surface.
   */
  permission?: boolean
  /**
   * Whether the fake host exposes the `session` surface (default true). Set
   * false to model a host without session hooks (the `g_session` degradation
   * path in `setup.ts`).
   */
  session?: boolean
  /**
   * Whether the fake host exposes the `tool` surface (default true). Set false
   * to model a host without tool hooks (the `g_tool` degradation path).
   */
  tool?: boolean
  /**
   * Whether the fake host exposes the `tui.toast` surface (default false).
   * The recorded calls land in the returned `toasts`; `toastReject` makes
   * each `show` reject so the failure path is testable.
   */
  tui?: boolean
  /** When set (with `tui`), every toast `show` rejects with an Error. */
  toastReject?: boolean
  /**
   * Whether the fake host exposes `session.prompt` (default true when the
   * session surface exists). Recorded calls land in the returned
   * `sessionPrompts`; `sessionPromptReject` makes each prompt reject so the
   * failure path is testable.
   */
  sessionPrompt?: boolean
  /** When set, every `session.prompt` rejects with an Error. */
  sessionPromptReject?: boolean
  /**
   * When set, the fake host exposes `app` (v2 Context.app identity block)
   * carrying this version string; feeds the host-compat guard at setup.
   */
  appVersion?: string
}): FakeHost {
  const withPermission = opts?.permission ?? true
  const withSession = opts?.session ?? true
  const withTool = opts?.tool ?? true
  const toolHooks: Record<string, (event: any) => Promise<void> | void> = {}
  const sessionHooks: Record<string, (input: any) => Promise<void> | void> = {}
  const permissionHooks: Record<string, (event: any) => Promise<void> | void> = {}
  const sessionRecords = opts?.sessionRecords
  const { push, subscribe } = makeEventBus()
  const toasts: Array<{ message: string; variant?: string }> = []
  const sessionPrompts: Array<{ sessionID: string; text: string }> = []
  const withSessionPrompt = opts?.sessionPrompt ?? true
  const host: Host = {
    ...(withTool
      ? {
          tool: {
            hook: async (name: string, cb: any): Promise<unknown> => {
              toolHooks[name] = cb
              return { dispose: (): void => {} }
            },
          },
        }
      : {}),
    ...(withSession
      ? {
          session: {
            hook: async (name: string, cb: any): Promise<unknown> => {
              sessionHooks[name] = cb
              return { dispose: (): void => {} }
            },
            ...(opts?.sessionGet
              ? { get: opts.sessionGet }
              : opts?.throwingGet
                ? {
                    get: async (): Promise<any> => {
                      throw new Error("not visible")
                    },
                  }
                : sessionRecords
                  ? {
                      get: async ({ sessionID }: { sessionID: string }): Promise<any> =>
                        sessionRecords.get(sessionID),
                    }
                  : {}),
            ...(withSessionPrompt
              ? {
                  prompt: async (input: { sessionID: string; text: string }): Promise<unknown> => {
                    if (opts?.sessionPromptReject) throw new Error("prompt failed")
                    sessionPrompts.push(input)
                    return undefined
                  },
                }
              : {}),
          },
        }
      : {}),
    event: { subscribe },
    ...(opts?.tui
      ? {
          tui: {
            toast: {
              show: async (input: { message: string; variant?: string }): Promise<unknown> => {
                if (opts?.toastReject) throw new Error("toast failed")
                toasts.push(input)
                return undefined
              },
            },
          },
        }
      : {}),
    ...(opts?.appVersion !== undefined
      ? { app: { name: "opencode", version: opts.appVersion } }
      : {}),
    ...(withPermission
      ? {
          permission: {
            hook: async (name: string, cb: any): Promise<unknown> => {
              permissionHooks[name] = cb
              return { dispose: (): void => {} }
            },
          },
        }
      : {}),
  }
  return { host, toolHooks, sessionHooks, permissionHooks, pushEvent: push, toasts, sessionPrompts }
}

/**
 * Builds a storage-port stub for fake `Journaler` literals whose exercised
 * paths never touch the store. Every member throws, so an accidental
 * dereference fails the test loudly instead of silently misbehaving.
 * @returns The stub store.
 */
export function stubStore(): JournalStore {
  const unreachable = (): never => {
    throw new Error("stubStore: the fake journaler's exercised paths never touch the store")
  }
  return {
    capabilities: { fullTextSearch: false },
    withImmediateWrite: unreachable,
    appendTrace: unreachable,
    recordAnchor: unreachable,
    recordEvidence: unreachable,
    markEvidenceRecorded: unreachable,
    upsertApproval: unreachable,
    deleteApproval: unreachable,
    allApprovals: unreachable,
    putConfigRow: unreachable,
    deleteConfigRow: unreachable,
    setMeta: unreachable,
    saveFollowCursor: unreachable,
    readEntries: unreachable,
    countEntries: unreachable,
    readTrace: unreachable,
    listFamilies: unreachable,
    entriesAfterCursor: unreachable,
    searchText: unreachable,
    anchorsForVerify: unreachable,
    evidenceBundles: unreachable,
    getApproval: unreachable,
    searchApprovals: unreachable,
    approvalsForProject: unreachable,
    configRows: unreachable,
    getMeta: unreachable,
    getFollowCursor: unreachable,
  }
}

/** Fixed timestamp for every row the chain seeder writes: the fold
 *  re-derives hashes from the stored ts, so a constant keeps the seed math
 *  simple. */
export const SEED_TS = "2026-01-01T00:00:00.000Z"

/**
 * Seeds one chained row through the port inside a write unit: hashes the
 * canonical payload over the running head, inserts, and advances the state.
 * @param store The store to insert through.
 * @param harness The harness data key.
 * @param family The family key.
 * @param state The running chain state (mutated: `prevHash`).
 * @param entry The entry's data fields.
 * @param trustRoot Stamps the trust-root marker (provenance boundary).
 * @returns The inserted row's hash, seq, and cursor token.
 */
function seedRow(
  store: JournalStore,
  harness: string,
  family: string,
  state: { prevHash: string },
  entry: Record<string, unknown>,
  trustRoot = false,
): { hash: string; seq: number; cursor: string } {
  return store.withImmediateWrite((tx) => {
    const data = { ...entry, ts: SEED_TS }
    const hash = recordHash(state.prevHash, SEED_TS, data)
    const inserted = tx.insertEntry({
      harness,
      family,
      ts: SEED_TS,
      type: typeof entry.type === "string" ? entry.type : "",
      payload: canonicalJson(data),
      prevHash: state.prevHash,
      hash,
      trustRoot,
    })
    state.prevHash = hash
    return { hash, seq: inserted.seq, cursor: inserted.cursor }
  })
}

/**
 * Builds a family seeder for hand-seeded journal fixtures: chained rows
 * plus epoch closes at the configured cadence, collecting the
 * published-shaped refs (composite source label).
 * @param store The store to seed through.
 * @param harness The harness data key.
 * @param family The family key.
 * @param epochEvery Data rows per committed epoch (0 = never close).
 * @returns The seeder with its collected refs and running state.
 */
export function chainSeeder(
  store: JournalStore,
  harness: string,
  family: string,
  epochEvery = 0,
): {
  refs: AnchorRef[]
  state: { prevHash: string }
  append: (
    entry: Record<string, unknown>,
    trustRoot?: boolean,
  ) => {
    hash: string
    seq: number
    cursor: string
  }
  closeEpoch: () => AnchorRef
} {
  const state = { prevHash: "" }
  const refs: AnchorRef[] = []
  let leaves: string[] = []
  let epochIndex = 0
  const closeEpoch = (): AnchorRef => {
    const root = merkleRoot(leaves)
    const head = leaves[leaves.length - 1]!
    seedRow(store, harness, family, state, {
      type: "chain-epoch",
      source: family,
      epoch: epochIndex,
      count: leaves.length,
      root,
      head,
    })
    const ref: AnchorRef = {
      sink: "",
      source: `${harness}/${family}`,
      epoch: epochIndex,
      root,
      head,
      ts: SEED_TS,
    }
    refs.push(ref)
    epochIndex += 1
    leaves = []
    return ref
  }
  return {
    refs,
    state,
    append(entry, trustRoot = false) {
      const row = seedRow(store, harness, family, state, entry, trustRoot)
      leaves.push(row.hash)
      if (epochEvery > 0 && leaves.length >= epochEvery) closeEpoch()
      return { hash: row.hash, seq: row.seq, cursor: row.cursor }
    },
    closeEpoch,
  }
}

/**
 * Creates a fresh temp directory for a test's metrics or project files. The
 * OpenCode family root (`opencode/`) is pre-created so tests can write
 * journal fixtures under it without a separate mkdir.
 * @param prefix Name prefix for the directory.
 * @returns The absolute temp directory path.
 */
/**
 * Seeds draft plan rows into a temp home's journal database, so a later boot
 * over the same home reads them through the plan store (the DB-backed plan
 * fixtures; the plan-store file tree is gone). The caller owns the home's
 * lifetime.
 * @param home The turnstile home directory holding the journal database.
 * @param projectDir The project directory the plan scope is keyed under.
 * @param files The plan name → body pairs to record as drafts. Bodies must
 *     be pairwise distinct: the row key is the content hash.
 */
export function seedDraftPlans(
  home: string,
  projectDir: string,
  files: Record<string, string>,
): void {
  // Canonicalize the project dir first: a test chdirs into it and the gate
  // scopes by `process.cwd()`, which macOS resolves (/var → /private/var);
  // seeding under the unresolved spelling would key a different scope.
  const realDir = fs.realpathSync(projectDir)
  const db = openDatabase(path.join(home, "turnstile.db"))
  const port: PlansStorePort = { harness: "opencode", store: db.store, journal: () => {} }
  for (const [name, body] of Object.entries(files)) recordDraftPlan(port, realDir, name, body)
  closeDatabase(db)
}

/**
 * Records one draft plan row through a hooks-core context's journaler, so a
 * test that dispatches a planner can seed the round's plan in one line (the
 * store state production has after a healthy planner delivery). The row is
 * keyed under the context's resolved project dir for the session.
 * @param ctx The hooks-core context (its journaler is the plan-store port).
 * @param sessionID The parent session whose project dir scopes the row.
 * @param text The plan text to record (the row name derives from its
 *     shallowest heading when `name` is omitted).
 * @param name Optional explicit plan row name.
 * @param updatedAt Optional exact `updatedAt` stamp to re-stamp the row
 *     with after the record (the equal-timestamp seam: a boundary test
 *     constructs a row stamped exactly at the freshness anchor without
 *     sleeping). The stamp must stay ISO, the format every row carries.
 * @returns True when the row landed.
 */
export function seedPlanRow(
  ctx: { journaler: PlansStorePort; currentProjectDir(sessionID: string): string },
  sessionID: string,
  text: string,
  name?: string,
  updatedAt?: string,
): boolean {
  const rowName = name ?? planNameFromHeading(text)
  const landed = recordDraftPlan(ctx.journaler, ctx.currentProjectDir(sessionID), rowName, text)
  if (landed && updatedAt !== undefined) restampPlanRow(ctx, sessionID, rowName, updatedAt)
  return landed
}

/**
 * Re-stamps one plan row's `updatedAt` in place (same key, same content):
 * the equal-timestamp seam behind {@link seedPlanRow}'s `updatedAt` option.
 * @param ctx The hooks-core context (its journaler is the plan-store port).
 * @param sessionID The parent session whose project dir scopes the row.
 * @param rowName The plan row name to re-stamp.
 * @param updatedAt The exact ISO stamp to write.
 */
function restampPlanRow(
  ctx: { journaler: PlansStorePort; currentProjectDir(sessionID: string): string },
  sessionID: string,
  rowName: string,
  updatedAt: string,
): void {
  const project = projectScope(ctx.currentProjectDir(sessionID))
  const rows = ctx.journaler.store.approvalsForProject(ctx.journaler.harness, project)
  const row = rows.find((r) => r.name === rowName)
  if (row === undefined) return
  ctx.journaler.store.upsertApproval({ ...row, updatedAt })
}

/**
 * Deletes one plan's draft row from a temp home's journal database (the DB
 * analogue of removing a plan file). The caller owns the home's lifetime.
 * @param home The turnstile home directory holding the journal database.
 * @param projectDir The project directory the plan scope is keyed under.
 * @param name The plan name whose rows are removed.
 */
export function removeDraftPlan(home: string, projectDir: string, name: string): void {
  const realDir = fs.realpathSync(projectDir)
  const db = openDatabase(path.join(home, "turnstile.db"))
  const scope = projectScope(realDir)
  for (const row of db.store.approvalsForProject("opencode", scope)) {
    if (row.name === name) db.store.deleteApproval("opencode", scope, row.key)
  }
  closeDatabase(db)
}

export function tmpDir(prefix = "turnstile-test-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  fs.mkdirSync(path.join(dir, "opencode"), { recursive: true })
  return dir
}

/**
 * Creates a project directory whose realpath differs from its lexical form
 * (a symlink inside a temp dir), so the canonical and legacy scope tokens are
 * distinct on every platform: a plain temp dir carries two tokens only where
 * the temp path itself is a symlink alias (macOS /var to /private/var), and a
 * Linux temp dir does not.
 * @returns The symlinked project directory path.
 */
export function symlinkedProjectDir(): string {
  const dir = tmpDir()
  const link = path.join(dir, "project")
  fs.symlinkSync(dir, link)
  return link
}

/**
 * Mangles the `entries` table of an already-initialized journal database
 * down to two columns (a hand-corrupted database): the version stamp still
 * says this build, so the table-shape guard at open refuses the file with
 * the "stamp and the tables disagree" hard stop. The CLI failure-path tests
 * use this to simulate an unusable journal database and hold the wrapping
 * (exit code, command prefix, error envelope) around the refusal.
 * @param dbPath The journal database path.
 */
export function crippleEntriesTable(dbPath: string): void {
  const db = new DatabaseSync(dbPath)
  try {
    db.exec("DROP TABLE entries")
    db.exec("CREATE TABLE entries (id INTEGER PRIMARY KEY, payload TEXT)")
  } finally {
    db.close()
  }
}

/**
 * Builds an env that isolates config resolution from the developer's real
 * environment: `TURNSTILE_CONFIG` points at an empty config file in the
 * given temp dir and `TURNSTILE_HOME` pins the temp dir itself, so the real
 * `~/.config/opencode/turnstile.json`, any real `TURNSTILE_*` variables, and
 * the real user journal never leak into tests. Injected wholesale via
 * `opts.env` (which replaces `process.env`).
 * @param dir Temp directory to place the empty config file in and to pin
 *     as the turnstile home.
 * @returns The isolated env map.
 */
export function isolatedEnv(dir: string): Record<string, string> {
  const configPath = path.join(dir, "empty-config.json")
  fs.writeFileSync(configPath, JSON.stringify({}))
  return {
    TURNSTILE_CONFIG: configPath,
    TURNSTILE_HOME: dir,
    // The fixture homes simulate existing installs (legacy JSONL seeds
    // beside the database); the startup guards' escape hatch keeps those
    // boots running. The guards themselves are covered in
    // tests/journal/migrate.test.ts.
    TURNSTILE_SKIP_STARTUP_GUARDS: "1",
  }
}

/**
 * Reads and parses the JSON journal entries of a metrics home, oldest-first.
 * The journaler writes to the one SQLite database per turnstile home, so the
 * reader opens that database read-only-style (open, read, close) and returns
 * the rows in the same parsed shape the JSONL journal files held: the
 * payload's data fields plus the chain fields. `relative` keeps the old
 * file-path signature: the shared journal (`turnstile.jsonl`, the default)
 * selects every family, a `sessions/<id>.jsonl` path selects that session's
 * family, and any other name selects the family named by the basename.
 * @param metricsDir The metrics home (the config `home` value).
 * @param relative Journal file path relative to the family root (defaults
 *     to the shared `turnstile.jsonl`).
 * @returns Parsed journal entries (empty when the database does not exist).
 */
export function journalEntries(
  metricsDir: string,
  relative = "turnstile.jsonl",
): Array<Record<string, any>> {
  return journalChainRows(metricsDir, relative).map(
    ({ seq: _seq, prevHash: _prevHash, hash: _hash, ...entry }) => entry,
  )
}

/**
 * Reads the journal database rows with their chain fields attached, for the
 * suites that assert chaining. Same read path and ordering as
 * {@link journalEntries}.
 * @param metricsDir The metrics home (the config `home` value).
 * @param relative Journal file path relative to the family root (defaults
 *     to the shared `turnstile.jsonl`).
 * @returns Parsed rows: the payload's data fields plus `seq`, `prevHash`,
 *     and `hash` (empty when the database does not exist).
 */
export function journalChainRows(
  metricsDir: string,
  relative = "turnstile.jsonl",
): Array<Record<string, any>> {
  const dbPath = path.join(metricsDir, "turnstile.db")
  if (!fs.existsSync(dbPath)) return []
  const opened = openDatabase(dbPath)
  try {
    const family = relative === "turnstile.jsonl" ? undefined : path.basename(relative, ".jsonl")
    return opened.store.readEntries({ family }).map((row) => ({
      ...JSON.parse(row.payload),
      seq: row.seq,
      prevHash: row.prevHash,
      hash: row.hash,
    }))
  } finally {
    closeDatabase(opened)
  }
}

/**
 * Builds a ledger whose boot replay folds the rows the journaler wrote to
 * the metrics home's journal database: the DB-backed boot for the
 * restart-restoration scenarios. The replay reads the database through the
 * journaler's storage port, so the seeded rows are the whole story (no file
 * channel to sync). The ledger and the seeding journaler share the database
 * file, not the handle: the boot opens its own journaler over the same home.
 * @param metricsDir The metrics home (the config `home` value).
 * @param opts Optional ledger overrides: `maxSessions` (default 64),
 *     `replayTailLines` (default 2000), and `verifyReplay` (default false).
 * @returns The booted ledger.
 */
export function ledgerOverJournalerRows(
  metricsDir: string,
  opts?: {
    maxSessions?: number
    replayTailLines?: number
    verifyReplay?: boolean
  },
): GateLedger {
  const base = defaultConfig({})
  const journaler = createJournalerForConfig(
    { ...base, home: metricsDir, trace: false },
    {},
    "opencode",
  )
  return createLedgerForConfig({ ...base, home: metricsDir }, journaler, {
    maxSessions: opts?.maxSessions,
    replayTailLines: opts?.replayTailLines,
    verifyReplay: opts?.verifyReplay,
  })
}

/**
 * Creates a DB-backed journaler over a temp turnstile home, the test-side
 * twin of the production wiring (`createJournalerForConfig` with the OpenCode
 * harness). The caller owns the returned home directory's lifetime.
 * @param home The turnstile home (the database is created inside it).
 * @param opts Optional overrides: `trace` (default false), `epochEntries`
 *     (default 512), and `tamperEnabled` (default true).
 * @returns The journaler.
 */
export function testJournaler(
  home: string,
  opts?: {
    trace?: boolean
    epochEntries?: number
    tamperEnabled?: boolean
    /** The harness data key the journaler stamps (default 'opencode'). */
    harness?: string
  },
): Journaler {
  const base = defaultConfig({})
  return createJournalerForConfig(
    {
      ...base,
      home,
      trace: opts?.trace ?? false,
      tamperEvidence: {
        ...base.tamperEvidence,
        enabled: opts?.tamperEnabled ?? true,
        epochEntries: opts?.epochEntries ?? 512,
      },
    },
    {},
    opts?.harness ?? "opencode",
  )
}

/**
 * Seeds journal entries into a temp home's journal database through a fresh
 * journaler, so a later boot's replay folds them (the restart-restoration
 * fixtures). The caller owns the home directory's lifetime; the seeding
 * journaler shares the database file, not a handle, with any later boot.
 * @param metricsDir The metrics home (the config `home` value).
 * @param entries The entries to journal, in append order.
 */
export function seedJournal(metricsDir: string, entries: Array<Record<string, unknown>>): void {
  const journaler = testJournaler(metricsDir)
  for (const e of entries) journaler.journal(e)
}

/**
 * Seeds journal entries under an explicit harness value, so a test can place
 * rows under a second harness key and the read surfaces' cross-harness
 * visibility is exercised (the #524 shape: one database, vendor keys).
 * @param home The turnstile home (the database is created inside it).
 * @param entries The entries to journal, in append order.
 * @param harness The harness data key to stamp.
 */
export function seedJournalHarness(
  home: string,
  entries: Array<Record<string, unknown>>,
  harness: string,
): void {
  const journaler = testJournaler(home, { harness })
  for (const e of entries) journaler.journal(e)
}

/**
 * Extracts the type column a raw payload is seeded with: the payload's own
 * `type` field when it parses to an object carrying a string, else "" (the
 * journaler stamps the same value on journaled rows, so type-filtered reads
 * such as the session-tree child-edge discovery see raw-seeded rows too).
 * @param payload The raw payload text.
 * @returns The stamped type, or "" when the payload does not name one.
 */
function seededPayloadType(payload: string): string {
  try {
    const parsed: unknown = JSON.parse(payload)
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      const type = (parsed as Record<string, unknown>).type
      return typeof type === "string" ? type : ""
    }
  } catch {
    // Malformed payload: no type to stamp.
  }
  return ""
}

/**
 * Seeds raw payload rows directly into a home's journal database: rows whose
 * payload text is inserted verbatim (malformed JSON, non-object shapes), the
 * fixtures the journaler API cannot produce. Chain fields are left empty:
 * the replay and the CLI folds read the payload, and unverified reads never
 * check them. The `type` column is stamped from the payload's `type` field
 * (the journaler's own stamp), so column-filtered reads see raw rows too.
 * @param home The turnstile home (the database is created inside it).
 * @param family The family key to insert into.
 * @param payloads The raw payload texts, in append order.
 */
export function seedRawPayloads(home: string, family: string, payloads: string[]): void {
  const dbPath = path.join(home, "turnstile.db")
  const opened = openDatabase(dbPath)
  try {
    opened.store.withImmediateWrite((tx) => {
      for (const payload of payloads) {
        tx.insertEntry({
          harness: "opencode",
          family,
          ts: SEED_TS,
          type: seededPayloadType(payload),
          sessionID: family,
          payload,
          prevHash: "",
          hash: "",
        })
      }
    })
  } finally {
    closeDatabase(opened)
  }
}

/**
 * Parses raw journal seed lines into entry objects: a multi-line JSONL
 * string splits on newlines (a string array is already one line per
 * element), blank lines drop, and each remaining line parses as one JSON
 * entry. The shared shape the suite-local seed wrappers delegate to, so
 * the file-fixture seeding convention (raw JSONL text) has one parser.
 * @param lines Raw journal lines, as one JSONL text or one line per element.
 * @returns The parsed entries, in line order.
 */
export function parseSeedLines(lines: string | string[]): Array<Record<string, unknown>> {
  const raw = typeof lines === "string" ? lines.split("\n") : lines
  return raw.filter((l) => l.trim() !== "").map((l) => JSON.parse(l) as Record<string, unknown>)
}

/**
 * Invokes a recorded tool hook callback, always awaited.
 * @param h The fake host tables.
 * @param name The hook name (`execute.before`, `execute.after`).
 * @param event The hook payload.
 */
export async function callTool(h: FakeHost, name: string, event: unknown): Promise<void> {
  const cb = h.toolHooks[name]
  assert.ok(cb, `no ${name} tool hook recorded`)
  await cb(event)
}

/**
 * Invokes a recorded session hook callback, always awaited.
 * @param h The fake host tables.
 * @param name The hook name (`prompt`, `generate`, `compaction`).
 * @param input The hook payload.
 */
export async function callSession(h: FakeHost, name: string, input: unknown): Promise<void> {
  const cb = h.sessionHooks[name]
  assert.ok(cb, `no ${name} session hook recorded`)
  await cb(input)
}

/**
 * Invokes a recorded permission hook callback, always awaited. Used to drive
 * the `evaluate` handler directly (the host calls it on a permission request).
 * @param h The fake host tables.
 * @param name The hook name (`evaluate`).
 * @param event The permission payload (mutated in place by the handler).
 */
export async function callPermission(h: FakeHost, name: string, event: unknown): Promise<void> {
  const cb = h.permissionHooks[name]
  assert.ok(cb, `no ${name} permission hook recorded`)
  await cb(event)
}

/**
 * Reads the rendered trace text of a metrics directory: the trace rows the
 * journaler wrote to the database, joined one line per row in the trace
 * contract's segment order (`ts | agent | event | detail[ | sessionID]`).
 * @param metricsDir The metrics directory (the turnstile home).
 * @returns The rendered trace lines, or "" when the database does not exist.
 */
export function traceText(metricsDir: string): string {
  const dbPath = path.join(metricsDir, "turnstile.db")
  if (!fs.existsSync(dbPath)) return ""
  const opened = openDatabase(dbPath)
  try {
    return opened.store
      .readTrace({})
      .map(
        (r) =>
          `${r.ts} | ${r.agent} | ${r.event} | ${r.detail}${r.sessionID ? ` | ${r.sessionID}` : ""}`,
      )
      .join("\n")
  } finally {
    closeDatabase(opened)
  }
}

/**
 * Polls a predicate until it holds or a timeout elapses. Used to wait for
 * the plugin's async event-loop consumer to process pushed events.
 * @param predicate The condition to await; must eventually hold.
 * @param ms Max milliseconds to wait before failing.
 */
export async function waitUntil(predicate: () => boolean, ms = 1000): Promise<void> {
  const deadline = Date.now() + ms
  while (!predicate() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  assert.ok(predicate(), "waitUntil: condition not met within timeout")
}

/** Controls for a clock frozen by {@link frozenClock}. */
export interface FrozenClock {
  /** Advances the frozen clock by the given number of milliseconds. */
  advance(ms: number): void
  /** Restores the original `Date.now`; safe to call more than once. */
  restore(): void
}

/**
 * Freezes `Date.now` at the call moment for a test's duration, so latch TTLs
 * and marker timestamps can be aged deterministically instead of by sleeping.
 * The original `Date.now` is restored both by {@link FrozenClock.restore}
 * (idempotent) and through the test's `after` hook, so a failed assertion
 * never leaks the patch into a later test.
 * @param t The test context, used to register the after-hook restore.
 * @returns Controls for advancing and restoring the frozen clock.
 */
export function frozenClock(t: TestContext): FrozenClock {
  const realNow = Date.now
  let value = realNow()
  ;(Date as unknown as { now: () => number }).now = (): number => value
  let restored = false
  const restore = (): void => {
    if (restored) return
    restored = true
    ;(Date as unknown as { now: () => number }).now = realNow
  }
  t.after(restore)
  return {
    advance: (ms: number): void => {
      value += ms
    },
    restore,
  }
}

/**
 * Builds the orchestrator policy text a test can expect to be prepended for
 * the given injected config overrides: the same builder the plugin runs at
 * setup time (`orchestratorPolicyFor`) over the code defaults merged with
 * the overrides through the repo's layered-resolution primitive
 * (`mergeConfig`), so tests never re-implement config resolution or the
 * policy text itself.
 * @param overrides Injected config overrides, the same shape as a test
 *     boot's `config` patch (typically includes a temp `home`).
 * @returns The policy text the plugin would prepend for that config.
 */
export function expectedPolicy(overrides: Record<string, unknown> = {}): string {
  const { config } = mergeConfig(defaultConfig({}), overrides)
  return orchestratorPolicyFor(config)
}
