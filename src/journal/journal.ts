/**
 * @fileoverview Telemetry boundary: JSONL journal and human-readable trace
 * persistence. A `Journaler` instance is created per plugin setup from the
 * resolved config and injected into the state, gate, and wiring layers,
 * so no module-level paths exist and tests can redirect all writes. Journaling is
 * fail-open by contract: no write ever breaks execution.
 */

import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"

import { merkleRoot, recordHash } from "./chain.ts"
import { publishRefs } from "./anchor.ts"
import {
  REPLAY_SESSION_RE,
  appendLine,
  createJournalSinks,
  ensureParentDirOnce,
  formatTraceLine,
  now,
  sessionJournalPath,
} from "./journal-sinks.ts"
import type { JournalSinks } from "./journal-sinks.ts"
import { withFileLock } from "./lockfile.ts"
import type { AnchorRef, AnchorSink } from "../util/types.ts"

export {
  REPLAY_SESSION_RE,
  appendLine,
  now,
  rotateIfLarge,
  sessionJournalPath,
} from "./journal-sinks.ts"

/**
 * Resolves the XDG data base from an environment. Relative `XDG_DATA_HOME`
 * or `HOME` values are ignored: the XDG spec demands the former be
 * absolute, and this plugin's contract is that the resulting path is never
 * relative.
 * @param env Environment to consult; defaults to `process.env`.
 * @returns The absolute data base directory.
 */
function xdgDataHome(env: Record<string, string | undefined>): string {
  const abs = (v: string | undefined): string | undefined =>
    v !== undefined && path.isAbsolute(v) ? v : undefined
  const home = abs(env.HOME) ?? os.homedir()
  return abs(env.XDG_DATA_HOME) ?? path.join(home, ".local/share")
}

/**
 * Resolves the default metrics home from an environment. The value is a
 * parent home shared by both harnesses: the OpenCode journals nest under
 * `<home>/opencode` (see `opencodeMetricsDir` in `src/config/config.ts`)
 * and the Claude Code journals under `<home>/claude-code`. Relative
 * `XDG_DATA_HOME` or `HOME` values are ignored (see `xdgDataHome`).
 * @param env Environment to consult; defaults to `process.env`.
 * @returns The absolute default metrics home.
 */
export function defaultMetricsDir(env: Record<string, string | undefined> = process.env): string {
  return path.join(xdgDataHome(env), "turnstile")
}

/**
 * Resolves the pre-rename default metrics root (the OpenCode family root
 * before the metrics home became harness-neutral). Read fallback only:
 * the standalone evidence and review surfaces walk this tree so journals
 * written by an older install stay visible; nothing writes here.
 * @param env Environment to consult; defaults to `process.env`.
 * @returns The absolute legacy default metrics directory.
 */
export function legacyDefaultMetricsDir(
  env: Record<string, string | undefined> = process.env,
): string {
  return path.join(xdgDataHome(env), "opencode", "metrics")
}

/**
 * Environment variable that overrides the turnstile home. Defined here (the
 * lowest persistence boundary, which `src/config/config.ts` imports) so the
 * name has one canonical source without an import cycle.
 */
export const TURNSTILE_HOME_ENV = "TURNSTILE_HOME"

/**
 * Resolves the turnstile home from an environment: an absolute
 * `TURNSTILE_HOME` value wins; anything else (unset, empty, or relative)
 * falls back to `~/.turnstile` under an absolute `HOME` (or the OS home),
 * so the result is never relative.
 * @param env Environment to consult; defaults to `process.env`.
 * @returns The absolute turnstile home directory.
 */
export function defaultTurnstileHome(
  env: Record<string, string | undefined> = process.env,
): string {
  const override = env[TURNSTILE_HOME_ENV]
  if (override !== undefined && path.isAbsolute(override)) return override
  const home = env.HOME !== undefined && path.isAbsolute(env.HOME) ? env.HOME : os.homedir()
  return path.join(home, ".turnstile")
}

/** Default metrics directory, used only before config resolves (e.g. to
 * journal a malformed config file). */
export const DEFAULT_METRICS_DIR: string = defaultMetricsDir()

/** Default JSONL journal path inside the OpenCode family root under
 * {@link DEFAULT_METRICS_DIR} (the family the runtime journals into). */
export const DEFAULT_JOURNAL_PATH: string = path.join(
  DEFAULT_METRICS_DIR,
  "opencode",
  "turnstile.jsonl",
)

/** One parsed journal entry (a JSON object line). */
export type JournalEntry = Record<string, unknown>

/**
 * Reads the current journal file and returns its parsed object entries,
 * oldest-first. Fail-open: any read or parse problem yields the entries
 * parsed so far (an unreadable or missing file yields []); a malformed
 * non-object line is skipped and the rest of the file still parses.
 * Rotation generations are NOT walked (only the current file is read), so
 * a count that straddles a rotation undercounts visibly in the summary
 * line, which is acceptable for a display-only surface (the reader feeds
 * the session-end summary; see `src/journal/summary.ts`).
 * @param journalPath Absolute path of the current JSONL journal file.
 * @returns The parsed entries, oldest-first.
 */
export function readJournalEntries(journalPath: string): JournalEntry[] {
  let text: string
  try {
    text = fs.readFileSync(journalPath, "utf8")
  } catch {
    // missing or unreadable journal: nothing to count
    return []
  }
  const entries: JournalEntry[] = []
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue
    try {
      const parsed: unknown = JSON.parse(line)
      // Plain objects only: arrays and JSON scalars are not entry shapes.
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
        entries.push(parsed as JournalEntry)
      }
    } catch {
      // malformed line: skip, keep the rest
    }
  }
  return entries
}

/** Telemetry writer injected into the state, gate, and wiring layers. */
export interface Journaler {
  /** Absolute path of the shared (legacy fallback) JSONL journal file. */
  journalPath: string
  /** Absolute path of the per-session journal directory. */
  sessionsDir: string
  /** Absolute path of the human-readable trace file. */
  tracePath: string
  /**
   * Resolves the journal file that owns a parent session's entries. An ID
   * failing the replay-session shape rule falls back to the shared journal
   * path, mirroring `sinkFor`.
   * @param parentID The parent session ID.
   * @returns The absolute path `<sessionsDir>/<parentID>.jsonl`, or the
   *     shared journal path for a non-conforming ID.
   */
  journalPathFor(parentID: string): string
  /**
   * Appends one structured entry to the JSONL journal, timestamped.
   * @param entry The journal entry; a `ts` field is prepended.
   */
  journal(entry: Record<string, unknown>): void
  /**
   * Appends one line to the trace file in the AGENTS.md trace contract
   * format (`YYYY-MM-DD HH:MM | agent | event | detail`). No-op when the
   * config disables the trace.
   * @param agent The acting agent label (e.g. `orchestrator`, `reviewer`).
   * @param event The event kind (e.g. `dispatch`, `gate`, `verdict`).
   * @param detail Free-form event detail, truncated to 200 characters.
   * @param sessionID Optional session ID; when provided it is appended as a
   *     trailing ` | <id>` segment after `detail`. Omitting it leaves the
   *     four documented segments (`ts | agent | event | detail`) byte-identical.
   */
  traceEvent(agent: string, event: string, detail: string, sessionID?: string): void
  /**
   * Binds the anchor sinks resolved at setup (called once, before hooks
   * register). Until bound, `anchor()` closes partial epochs but keeps the
   * refs pending; publish fires to whatever sinks are bound at that time.
   * @param sinks The resolved anchor sinks.
   */
  bindAnchorSinks(sinks: AnchorSink[]): void
  /**
   * Closes the current partial epoch on every journal family with
   * unanchored rows and fire-and-forget publishes all pending anchor refs
   * to the bound sinks. Fail-open: sink rejections journal
   * `{type:"error", error:"anchor-publish: …"}` and never throw. No-op when
   * tamper evidence is disabled.
   * @param trigger What fired the anchor (task completion or session end).
   * @param _sessionID The parent session ID, when known (reserved for
   *     per-session attribution; unused today).
   */
  anchor(trigger: "task-complete" | "session-end", _sessionID?: string): void
  /**
   * Awaitable variant of {@link anchor} for callers that must observe the
   * publish completion before acting on the journal state (the session-end
   * verify runs after this resolves so freshly published refs count as
   * anchored). Same fail-open contract: sink rejections journal
   * `{type:"error", error:"anchor-publish: …"}` and never throw. No-op when
   * tamper evidence is disabled.
   * @param trigger What fired the anchor (task completion or session end).
   * @param _sessionID The parent session ID, when known (reserved for
   *     per-session attribution; unused today).
   */
  anchorAsync(trigger: "task-complete" | "session-end", _sessionID?: string): Promise<void>
}

/** Per-file-family hash-chain state, the sibling of the tick counters. */
interface FamilyChain {
  /** Sequence number of the last appended row (0-based). */
  seq: number
  /** Hash of the last appended row ("" at a chain start). */
  prevHash: string
  /** 0-based index of the epoch currently accumulating. */
  epochIndex: number
  /** Data-row hashes accumulated in the current (possibly partial) epoch. */
  epochHashes: string[]
  /** Byte size of the family's current file after this writer's last append
   *  (0 before the first append); the delta-resync baseline. */
  tailOffset: number
}

/** A chained append's `<file>.lock` staleness bound: the critical section
 *  spans one tail read plus one append (milliseconds-wide), so a lock older
 *  than this marks a crashed holder. */
const APPEND_LOCK_STALE_MS = 10_000

/** The lock options a chained append passes to the file-lock boundary. */
interface AppendLockOptions {
  /** Max milliseconds to retry acquiring before degrading (see
   *  `createJournaler`'s `lockTimeoutMs`). */
  timeoutMs?: number
  /** Test seam invoked inside the critical section, before the head
   *  re-read (see `createJournaler`'s `lockSeam`). */
  onAcquired?: () => void
}

/**
 * Resolves the family label a journal file belongs to: `"shared"` for the
 * shared journal, the sanitized parent session ID for a session sink
 * (matching `sinkFor`'s routing).
 * @param sinks The sink capability (names the shared journal path).
 * @param file The resolved journal file path.
 * @returns The family label.
 */
function familyLabel(sinks: JournalSinks, file: string): string {
  if (file === sinks.journalPath) return "shared"
  return path.basename(file).replace(/\.jsonl$/, "")
}

/**
 * Appends one chained row to `file`: computes the record hash over the
 * canonical payload, appends the row with the chain fields last, and
 * advances the chain state. The caller decides epoch bookkeeping.
 * @param file The journal file to append to.
 * @param ts The row timestamp.
 * @param payload The row payload (`ts` included, chain fields excluded).
 * @param chain The family's chain state (mutated in place).
 * @returns The appended row's hash.
 */
function appendChainedRow(
  file: string,
  ts: string,
  payload: Record<string, unknown>,
  chain: FamilyChain,
): string {
  const hash = recordHash(chain.prevHash, ts, payload)
  appendLine(file, JSON.stringify({ ...payload, seq: chain.seq, prevHash: chain.prevHash, hash }))
  chain.seq++
  chain.prevHash = hash
  // Remember the file's byte size so the next append's head revalidation can
  // read only the bytes appended since now (a failed stat leaves 0, which
  // sends the next resync down the full-scan fallback).
  chain.tailOffset = fileSizeOrNull(file) ?? 0
  return hash
}

/**
 * Closes the current epoch on a family: appends a chained `chain-epoch`
 * row carrying the Merkle root and head, records the pending anchor ref,
 * and resets the epoch window (the epoch row itself is chained but is not
 * a data row of the next epoch).
 * @param sinks The sink capability (family label).
 * @param file The journal file the epoch closed on.
 * @param chain The family's chain state (mutated in place).
 * @param pendingRefs The pending anchor-ref list (appended to).
 */
function closeEpoch(
  sinks: JournalSinks,
  file: string,
  chain: FamilyChain,
  pendingRefs: AnchorRef[],
): void {
  const ts = now()
  const count = chain.epochHashes.length
  const root = merkleRoot(chain.epochHashes)
  const head = chain.epochHashes[count - 1]!
  const source = familyLabel(sinks, file)
  const epochRow = {
    type: "chain-epoch",
    source,
    epoch: chain.epochIndex,
    count,
    root,
    head,
    ts,
  }
  appendChainedRow(file, ts, epochRow, chain)
  pendingRefs.push({ sink: "", source, epoch: chain.epochIndex, root, head, ts })
  chain.epochIndex++
  chain.epochHashes = []
}

/**
 * Seeds one family's chain state from its on-disk rows: walks the family's
 * rotation generations oldest-first (then the current file) and continues
 * `seq`/`prevHash` from the last chained row, recovering the epoch window
 * (data-row hashes after the last `chain-epoch` row) and the epoch index so
 * a journaler created after a host restart keeps the chain continuous.
 * Missing or unreadable files contribute nothing; rows without a `hash`
 * field (legacy unchained rows) are inert.
 * @param file The family's current journal file path.
 * @param maxGenerations The rotation generation count convention.
 * @returns The seeded chain state (fresh when no chained rows exist).
 */
function seedFamilyChain(file: string, maxGenerations: number): FamilyChain {
  const chain: FamilyChain = {
    seq: 0,
    prevHash: "",
    epochIndex: 0,
    epochHashes: [],
    tailOffset: 0,
  }
  for (let gen = maxGenerations; gen >= 1; gen--) seedFromFile(chain, `${file}.${gen}`)
  seedFromFile(chain, file)
  return chain
}

/**
 * Folds one generation file's chained rows into the seeding chain state.
 * The epoch index is seeded from the MAX committed epoch field seen, not a
 * row count: after rotation prunes early generations, a fresh journaler
 * must continue the family's monotonic epoch numbering, not restart it.
 * @param chain The chain state being seeded (mutated in place).
 * @param file The generation file to read (missing/unreadable: no-op).
 */
function seedFromFile(chain: FamilyChain, file: string): void {
  let text: string
  try {
    text = fs.readFileSync(file, "utf8")
  } catch {
    return
  }
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue
    try {
      const row = JSON.parse(line) as Record<string, unknown>
      if (typeof row["hash"] !== "string") continue
      if (typeof row["seq"] === "number") chain.seq = row.seq + 1
      chain.prevHash = row["hash"]
      if (row["type"] === "chain-epoch") {
        const epoch = row["epoch"]
        if (typeof epoch === "number" && epoch >= chain.epochIndex) {
          chain.epochIndex = epoch + 1
        }
        chain.epochHashes = []
      } else {
        chain.epochHashes.push(row["hash"])
      }
    } catch {
      // malformed line: skip, keep the rest
    }
  }
}

/**
 * The chain state a journal file's tail implies, scanned newest-first
 * without walking rotation generations. `epochIndex` is null when no
 * `chain-epoch` row appears in the file (the epoch window extends into
 * earlier generations, so the window cannot be recovered from this file
 * alone); `undefined` means the scan is unusable (unreadable file,
 * malformed tail, or no chained rows) and the caller must reseed fully.
 * The returned `size` is the file's byte length, so callers can stamp the
 * delta-resync baseline without a second stat.
 * @param file The family's current journal file path.
 * @returns The tail-implied chain state, or undefined when unusable.
 */
function tailChainState(file: string):
  | {
      seq: number
      prevHash: string
      epochIndex: number | null
      epochHashes: string[]
      size: number
    }
  | undefined {
  let bytes: Buffer
  try {
    bytes = fs.readFileSync(file)
  } catch {
    return undefined
  }
  const text = bytes.toString("utf8")
  const state = {
    seq: 0,
    prevHash: "",
    epochIndex: null as number | null,
    epochHashes: [] as string[],
    size: bytes.length,
  }
  const lines = text.split("\n")
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!
    if (line.trim() === "") continue
    let row: Record<string, unknown>
    try {
      row = JSON.parse(line) as Record<string, unknown>
    } catch {
      return undefined // malformed tail: the cheap scan cannot be trusted
    }
    if (typeof row["hash"] !== "string") continue
    if (typeof row["seq"] !== "number") return undefined
    if (state.prevHash === "") {
      state.seq = row.seq + 1
      state.prevHash = row["hash"]
    }
    if (row["type"] === "chain-epoch") {
      // A corrupt epoch field makes the tail's index unusable: reseed fully
      // (seedFromFile ignores such rows and keeps the max committed index).
      if (typeof row["epoch"] !== "number") return undefined
      state.epochIndex = row["epoch"] + 1
      break // the epoch window is complete within this file
    }
    state.epochHashes.unshift(row["hash"])
  }
  if (state.prevHash === "") return undefined
  return state
}

/**
 * Byte window read back from the file's end to verify the last line on an
 * unchanged-size resync (a last line longer than this degrades to the
 * full-scan fallback instead of growing the window).
 */
const TAIL_WINDOW_BYTES = 8192

/**
 * Stats a file's byte size without throwing.
 * @param file The file path.
 * @returns The size in bytes, or null when the stat fails.
 */
function fileSizeOrNull(file: string): number | null {
  try {
    return fs.statSync(file).size
  } catch {
    return null
  }
}

/**
 * Reads the file's last line through an already-open fd, from a bounded
 * window at the end (head revalidation only needs the newest row).
 * @param fd The open file descriptor.
 * @param size The file's byte size.
 * @returns The last non-empty line ("" for an empty file), possibly
 *     truncated when the last line exceeds the tail window.
 */
function readTailLine(fd: number, size: number): string {
  const start = Math.max(0, size - TAIL_WINDOW_BYTES)
  const buf = Buffer.alloc(size - start)
  fs.readSync(fd, buf, 0, buf.length, start)
  const lines = buf.toString("utf8").split("\n")
  let end = lines.length - 1
  if (lines[end]!.trim() === "") end-- // trailing newline
  return end >= 0 ? lines[end]! : ""
}

/**
 * Checks the disk's last line is still the row this writer appended last:
 * an unchanged byte size is only a proxy for an unchanged tail (a same-size
 * rewrite would pass a length-only check), so the equal-size fast path must
 * confirm the head row's identity before trusting the in-memory chain.
 * @param tailLine The file's last line (possibly truncated by the tail
 *     window; an unparseable line means undecided).
 * @param chain The in-memory chain state from the writer's last append.
 * @returns True when the tail line's `hash`/`seq` are exactly the recorded
 *     head (the last appended row's hash and `chain.seq - 1`).
 */
function tailLineMatchesHead(tailLine: string, chain: FamilyChain): boolean {
  try {
    const row = JSON.parse(tailLine) as Record<string, unknown>
    return row["hash"] === chain.prevHash && row["seq"] === chain.seq - 1
  } catch {
    return false
  }
}

/**
 * Reads the family file's state through one open fd: the byte size, the
 * bytes appended since `fromByte` ("" when none), and the file's last line.
 * @param file The family's current journal file path.
 * @param fromByte The byte offset this writer last appended to.
 * @returns The file state, or undefined when the file cannot be opened,
 *     shrank below `fromByte` (rotation replaced it), or the delta is torn
 *     (it does not end with a newline: a foreign writer crashed mid-append,
 *     or the read came up short). A torn tail is separated with one newline
 *     before declining, so the fallback scan and this append see complete
 *     lines; on a short read the extra newline is an inert blank line.
 */
function fileStateAfter(
  file: string,
  fromByte: number,
): { size: number; delta: string; tailLine: string } | undefined {
  try {
    const fd = fs.openSync(file, "r")
    try {
      const size = fs.fstatSync(fd).size
      const tailLine = readTailLine(fd, size)
      if (size === fromByte) return { size, delta: "", tailLine }
      if (size < fromByte) return undefined
      const buf = Buffer.alloc(size - fromByte)
      const read = fs.readSync(fd, buf, 0, buf.length, fromByte)
      const delta = buf.toString("utf8", 0, read)
      if (!delta.endsWith("\n")) {
        fs.appendFileSync(file, "\n")
        return undefined
      }
      return { size, delta, tailLine }
    } finally {
      fs.closeSync(fd)
    }
  } catch {
    return undefined
  }
}

/**
 * Folds the rows appended since the writer's last append into the chain,
 * newest-first, mirroring `tailChainState`'s rules: rows without a hash are
 * skipped (unchained degradation rows are inert); the first chained row must
 * continue the in-memory head exactly (seq and prevHash) or the delta is
 * rejected; every chained row needs a numeric `seq`; a `chain-epoch` row
 * completes the window (a non-number epoch rejects the delta). A delta with
 * no chained rows leaves the chain unchanged (still valid).
 * @param chain The in-memory chain state from the writer's last append.
 * @param delta The bytes appended since then (whole lines, oldest-first).
 * @returns The updated chain state, or undefined when the delta cannot be
 *     trusted and the caller must fall back to the full tail scan.
 */
function foldTailDelta(chain: FamilyChain, delta: string): FamilyChain | undefined {
  let next: FamilyChain | undefined
  const lines = delta.split("\n")
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!
    if (line.trim() === "") continue
    let row: Record<string, unknown>
    try {
      row = JSON.parse(line) as Record<string, unknown>
    } catch {
      return undefined // malformed delta: the cheap fold cannot be trusted
    }
    if (typeof row["hash"] !== "string") continue
    if (typeof row["seq"] !== "number") return undefined
    if (!next) {
      if (row.seq !== chain.seq || row.prevHash !== chain.prevHash) return undefined
      // The newest delta row becomes the chain head, exactly as the full
      // tail scan would report it.
      next = { ...chain, seq: row.seq + 1, prevHash: row["hash"] }
    }
    if (row["type"] === "chain-epoch") {
      // A corrupt epoch field makes the delta unusable: reseed fully (the
      // full scan rejects identically, so both paths agree on what is bad).
      if (typeof row["epoch"] !== "number") return undefined
      next.epochIndex = row["epoch"] + 1
      next.epochHashes = []
      break // the epoch window is complete within the delta
    }
    next.epochHashes.unshift(row["hash"])
  }
  return next ?? { ...chain }
}

/**
 * The cheap resync: when the family file is exactly the size this writer
 * recorded after its last append, the disk tail is verified against the
 * recorded head (the last line must still be this writer's row) before the
 * in-memory head is trusted; when the file grew, fold only the new bytes.
 * @param file The family's current journal file path.
 * @param chain The in-memory chain state from the writer's last append.
 * @returns The resynced chain state with the observed file size stamped as
 *     `tailOffset`, or undefined when the delta path cannot decide and the
 *     caller must fall back to the full scan.
 */
function resyncFromDelta(file: string, chain: FamilyChain): FamilyChain | undefined {
  const state = fileStateAfter(file, chain.tailOffset)
  if (!state) return undefined
  if (state.delta === "") {
    return tailLineMatchesHead(state.tailLine, chain) ? chain : undefined
  }
  const folded = foldTailDelta(chain, state.delta)
  if (!folded) return undefined
  return { ...folded, tailOffset: state.size }
}

/**
 * Re-validates the in-memory family head against the journal file's actual
 * tail before a chained append. A second host process sharing the metrics
 * directory appends to the same files, so a stale in-memory head would fork
 * the chain. The revalidation is incremental: the writer remembers the file's
 * byte size after its last append and reads only the bytes appended since
 * then (an unchanged size is confirmed by reading back the last line and
 * comparing it with the recorded head, since size alone is a proxy). Anything
 * the delta cannot decide (a missing or shrank file, a malformed or
 * non-continuing delta) falls back to the full tail scan, and a
 * still-unusable tail reseeds from the full generation walk. Fail-open: every
 * read problem falls back.
 * @param file The family's current journal file path.
 * @param chain The in-memory chain state from the last append.
 * @param maxGenerations The rotation generation count (for a full reseed).
 * @returns The chain state to continue from.
 */
function resyncFamilyHead(file: string, chain: FamilyChain, maxGenerations: number): FamilyChain {
  const viaDelta = resyncFromDelta(file, chain)
  if (viaDelta) return viaDelta
  const tail = tailChainState(file)
  if (!tail) return seedFamilyChain(file, maxGenerations)
  if (tail.prevHash === chain.prevHash && tail.seq === chain.seq) {
    return { ...chain, tailOffset: tail.size }
  }
  if (tail.epochIndex === null) return seedFamilyChain(file, maxGenerations)
  return {
    seq: tail.seq,
    prevHash: tail.prevHash,
    epochIndex: tail.epochIndex,
    epochHashes: tail.epochHashes,
    tailOffset: tail.size,
  }
}

/**
 * Appends one entry under tamper evidence: chains the row, accumulates the
 * epoch, and closes the epoch when the configured cadence is reached. The
 * family's chain state is seeded lazily on first write (scanning the
 * existing rows) so a restarted host continues the chain instead of
 * forking it.
 * @param sinks The sink capability.
 * @param chains The per-file chain states (created on first write).
 * @param pendingRefs The pending anchor-ref list (appended to).
 * @param file The resolved journal file.
 * @param entry The journal entry; a `ts` field is prepended and any
 *     entry-supplied `ts` is overridden so the hashed timestamp is the row's.
 * @param epochEntries Data rows per Merkle epoch.
 * @param maxGenerations The rotation generation count (for chain seeding).
 */
function appendChainedEntryLocked(
  sinks: JournalSinks,
  chains: Map<string, FamilyChain>,
  pendingRefs: AnchorRef[],
  file: string,
  entry: Record<string, unknown>,
  epochEntries: number,
  maxGenerations: number,
): void {
  let chain = chains.get(file)
  if (chain) {
    // Another host process sharing the metrics dir may have appended since
    // our last write: re-validate the head against the file's tail so
    // interleaved writers continue one chain instead of forking it. Inside
    // the append lock this revalidation is unconditional and incremental
    // (only the bytes appended since our last write, plus a last-line
    // confirmation when the size is unchanged); the disk tail is the
    // only trusted chain head; the in-memory chain is a cache.
    chain = resyncFamilyHead(file, chain, maxGenerations)
  } else {
    chain = seedFamilyChain(file, maxGenerations)
  }
  chains.set(file, chain)
  const ts = now()
  const hash = appendChainedRow(file, ts, { ...entry, ts }, chain)
  chain.epochHashes.push(hash)
  if (chain.epochHashes.length >= epochEntries) closeEpoch(sinks, file, chain, pendingRefs)
}

/**
 * Appends one entry unchained: no `seq`/`prevHash`/`hash`, the same shape as
 * the `journal-lock:` error rows and legacy pre-chain rows. Used only by the
 * lock-timeout degradation: an unchained row never joins the hash chain, so a
 * concurrent writer's chain stays verifiable, and the tail scan and replay
 * skip rows without a `hash` when establishing the chain tail.
 * @param file The journal file to append to.
 * @param entry The journal entry; a `ts` field is prepended.
 */
function appendUnchainedEntry(file: string, entry: Record<string, unknown>): void {
  appendLine(file, JSON.stringify({ ts: now(), ...entry }))
}

/**
 * Journals one `journal-lock:` error row onto a journal file (unchained,
 * like the rotation error rows: the fold skips rows without a `hash`).
 * @param file The journal file to append the row to.
 * @param detail The lock-failure detail.
 */
function journalLockError(file: string, detail: string): void {
  appendUnchainedEntry(file, { type: "error", error: `journal-lock: ${detail}` })
}

/**
 * Appends one chained entry under the file-lock boundary: the resync (head
 * re-read from disk) and the append both run inside a per-file
 * `<file>.lock` critical section, closing the read-tail → append window
 * two concurrent hosts otherwise race through. Fail-open: when the lock
 * cannot be acquired within the retry bound, the append degrades to an
 * **unchained** row (no `seq`/`prevHash`/`hash`) beside a journaled
 * `journal-lock:` warning; an unchained row never joins the hash chain, so a
 * concurrent writer's chain stays verifiable and no `prevHash` fork can be
 * produced by the degradation path. No append is ever blocked or dropped.
 * A stale lock stolen on the way in is journaled too.
 * @param sinks The sink capability.
 * @param chains The per-file chain states (created on first write).
 * @param pendingRefs The pending anchor-ref list (appended to).
 * @param file The resolved journal file.
 * @param entry The journal entry; a `ts` field is prepended.
 * @param epochEntries Data rows per Merkle epoch.
 * @param maxGenerations The rotation generation count (for chain seeding).
 * @param lock The lock options (retry bound + test seam).
 */
function appendChainedEntry(
  sinks: JournalSinks,
  chains: Map<string, FamilyChain>,
  pendingRefs: AnchorRef[],
  file: string,
  entry: Record<string, unknown>,
  epochEntries: number,
  maxGenerations: number,
  lock: AppendLockOptions,
): void {
  const write = (): void =>
    appendChainedEntryLocked(sinks, chains, pendingRefs, file, entry, epochEntries, maxGenerations)
  ensureParentDirOnce(file)
  const result = withFileLock(
    file,
    { timeoutMs: lock.timeoutMs, staleMs: APPEND_LOCK_STALE_MS, onAcquired: lock.onAcquired },
    write,
  )
  if (result.stoleStale) journalLockError(file, `stale lock stolen: ${file}`)
  if (!result.held) {
    journalLockError(file, `append lock unavailable: ${file}`)
    appendUnchainedEntry(file, entry)
  }
}

/**
 * Journals the error rows for a batch of failed publishes (one row per
 * error string, fail-open).
 * @param errors The error strings from the publish fan-out.
 * @param journal The journaler's append (for fail-open error rows).
 */
function journalPublishErrors(
  errors: ReadonlyArray<{ sink: string; error: string }>,
  journal: (entry: Record<string, unknown>) => void,
): void {
  for (const e of errors) journal({ type: "error", error: `anchor-publish: ${e.sink}: ${e.error}` })
}

/**
 * Fire-and-forget publishes the pending anchor refs to the bound sinks via
 * the shared `publishRefs` fan-out. Every rejection journals an
 * `anchor-publish:` error row and never propagates; the refs are consumed
 * either way.
 * @param pendingRefs The pending anchor-ref list (consumed).
 * @param boundSinks The currently bound anchor sinks.
 * @param journal The journaler's append (for fail-open error rows).
 */
function publishPendingRefs(
  pendingRefs: AnchorRef[],
  boundSinks: readonly AnchorSink[],
  journal: (entry: Record<string, unknown>) => void,
): void {
  if (pendingRefs.length === 0 || boundSinks.length === 0) return
  const refs = pendingRefs.splice(0)
  void publishRefs(boundSinks, refs).then((errors) => journalPublishErrors(errors, journal))
}

/**
 * Awaitable variant of {@link publishPendingRefs}: resolves once every
 * publish settled (rejections journaled, never thrown), so a caller can
 * order work after the refs are durably anchored.
 * @param pendingRefs The pending anchor-ref list (consumed).
 * @param boundSinks The currently bound anchor sinks.
 * @param journal The journaler's append (for fail-open error rows).
 */
async function publishPendingRefsAwait(
  pendingRefs: AnchorRef[],
  boundSinks: readonly AnchorSink[],
  journal: (entry: Record<string, unknown>) => void,
): Promise<void> {
  if (pendingRefs.length === 0 || boundSinks.length === 0) return
  const refs = pendingRefs.splice(0)
  journalPublishErrors(await publishRefs(boundSinks, refs), journal)
}

/**
 * Appends one timestamped journal entry to its owning sink and runs the
 * rotation tick for that file, managing the per-file tick counter (created
 * on first write; keyed by resolved file path). Under tamper evidence the
 * row is chained and epoch bookkeeping runs; without it the row bytes are
 * the legacy unchained shape.
 * @param sinks The sink capability (sink resolution + rotation).
 * @param journalTicks The per-file tick counters, mutated in place.
 * @param chains The per-file chain states, mutated in place.
 * @param pendingRefs The pending anchor-ref list, mutated in place.
 * @param tamper The tamper-evidence options (enabled + epoch cadence).
 * @param maxGenerations The rotation generation count (for chain seeding).
 * @param lock The chained-append lock options (retry bound + test seam).
 * @param entry The journal entry; a `ts` field is prepended.
 */
function writeJournalEntry(
  sinks: JournalSinks,
  journalTicks: Map<string, { n: number }>,
  chains: Map<string, FamilyChain>,
  pendingRefs: AnchorRef[],
  tamper: { enabled: boolean; epochEntries: number } | undefined,
  maxGenerations: number,
  lock: AppendLockOptions,
  entry: Record<string, unknown>,
): void {
  const file = sinks.sinkFor(entry)
  if (tamper?.enabled) {
    appendChainedEntry(
      sinks,
      chains,
      pendingRefs,
      file,
      entry,
      tamper.epochEntries,
      maxGenerations,
      lock,
    )
  } else {
    appendLine(file, JSON.stringify({ ts: now(), ...entry }))
  }
  let tick = journalTicks.get(file)
  if (!tick) {
    tick = { n: 0 }
    journalTicks.set(file, tick)
  }
  sinks.tickRotate(file, tick)
}

/**
 * Creates a telemetry writer bound to the given metrics directory.
 * @param options.metricsDir Directory that receives both telemetry files.
 * @param options.trace Whether trace lines are written (journal always is).
 * @param options.maxBytes Rotation threshold per journal file.
 * @param options.maxGenerations Rotated generations kept per journal file.
 * @param options.archiveGenerations Gzip-compressed pruned generations kept
 *     per journal file family in `archive/` (cold storage; replay never
 *     reads it). 0 disables archiving.
 * @param options.rotateEveryEntries Hot path is append-only; the size check
 *     and rotation run once per this many appends (the rotation-bound
 *     rationale is documented on `JournalSinksOptions` in
 *     `journal-sinks.ts`). Entries between the check and the
 *     rename are the bounded overshoot.
 * @param options.perSession When true, entries carrying a resolvable parent
 *     sessionID route to `sessions/<parentID>.jsonl`; everything else stays
 *     on the shared `turnstile.jsonl`. Default false (single-file layout).
 * @param options.sinkFor Resolves the parent sessionID whose file owns an
 *     entry, or `""` for the shared sink. Consulted only when `perSession`
 *     is on and the entry carries a string `sessionID`. Bound late by the
 *     wiring (the ledger is built after the journaler).
 * @param options.tamper Tamper-evidence options: when `enabled`, every row
 *     is chained (`seq`/`prevHash`/`hash` appended last) and a chained
 *     `chain-epoch` Merkle row commits every `epochEntries` data rows per
 *     file family. Omitted or `enabled: false` restores the legacy
 *     unchained row shape.
 * @param options.lockTimeoutMs Max milliseconds the chained-append lock
 *     retries before degrading to an unlocked append with a journaled
 *     `journal-lock:` warning (default 1000).
 * @param options.lockSeam Test seam invoked inside the append lock's
 *     critical section, after the lock is acquired and before the chain
 *     head is re-read from disk. Production callers omit it; the
 *     contention test injects one to force a deterministic interleave.
 * @returns A Journaler writing `turnstile.jsonl` (and, when `perSession` is
 *     on, `sessions/<parentID>.jsonl`) plus `gate-events.log` under
 *     `options.metricsDir`.
 */
export function createJournaler(options: {
  metricsDir: string
  trace: boolean
  maxBytes: number
  maxGenerations: number
  archiveGenerations: number
  rotateEveryEntries: number
  perSession?: boolean
  sinkFor?: (sessionID: string) => string
  tamper?: { enabled: boolean; epochEntries: number }
  lockTimeoutMs?: number
  lockSeam?: () => void
}): Journaler {
  const sinks = createJournalSinks(options)
  // Counters per file, never shared: the journal, each session sink, and the
  // trace file each rotate on their own schedule (a trace-off journal still
  // counts its own ticks). Keyed by resolved file path; bounded by the live
  // session count plus the two fixed sinks.
  const journalTicks = new Map<string, { n: number }>()
  const traceTick = { n: 0 }
  // Per-file hash-chain state and the pending anchor refs, both meaningful
  // only when tamper evidence is enabled.
  const chains = new Map<string, FamilyChain>()
  const pendingRefs: AnchorRef[] = []
  let boundSinks: AnchorSink[] = []
  return {
    journalPath: sinks.journalPath,
    sessionsDir: sinks.sessionsDir,
    tracePath: sinks.tracePath,
    journalPathFor(parentID: string): string {
      return REPLAY_SESSION_RE.test(parentID)
        ? sessionJournalPath(options.metricsDir, parentID)
        : sinks.journalPath
    },
    journal(entry: Record<string, unknown>): void {
      writeJournalEntry(
        sinks,
        journalTicks,
        chains,
        pendingRefs,
        options.tamper,
        options.maxGenerations,
        { timeoutMs: options.lockTimeoutMs, onAcquired: options.lockSeam },
        entry,
      )
    },
    bindAnchorSinks(sinks_: AnchorSink[]): void {
      boundSinks = sinks_
    },
    anchor(_trigger: "task-complete" | "session-end", _sessionID?: string): void {
      if (!options.tamper?.enabled) return
      // Close every family's partial epoch so no data rows stay unanchored.
      for (const [file, chain] of chains) {
        if (chain.epochHashes.length > 0) closeEpoch(sinks, file, chain, pendingRefs)
      }
      publishPendingRefs(pendingRefs, boundSinks, (e) => this.journal(e))
    },
    async anchorAsync(
      _trigger: "task-complete" | "session-end",
      _sessionID?: string,
    ): Promise<void> {
      if (!options.tamper?.enabled) return
      for (const [file, chain] of chains) {
        if (chain.epochHashes.length > 0) closeEpoch(sinks, file, chain, pendingRefs)
      }
      await publishPendingRefsAwait(pendingRefs, boundSinks, (e) => this.journal(e))
    },
    traceEvent(agent: string, event: string, detail: string, sessionID?: string): void {
      if (!options.trace) return
      appendLine(sinks.tracePath, formatTraceLine(agent, event, detail, sessionID))
      // The trace file shares the journal's rotation bound (AGENTS.md
      // retention contract: bounded at (N + 1) × maxBytes per file).
      sinks.tickRotate(sinks.tracePath, traceTick)
    },
  }
}
