/**
 * @fileoverview Telemetry boundary: the `Journaler` seam the state, gate,
 * and wiring layers depend on, and the turnstile-home resolvers. The one
 * implementation is the DB journaler (`db-journaler.ts`) over the storage
 * port; this module only resolves the home, opens the database, and wires
 * the port. A `Journaler` instance is created per plugin setup from the
 * resolved config and injected, so no module-level paths exist and tests
 * can redirect all writes. Journaling is fail-open by contract: no write
 * ever breaks execution.
 */

import * as os from "node:os"
import * as path from "node:path"

import { createDbJournaler } from "./db-journaler.ts"
import { openDatabase } from "./db.ts"
import type { AnchorRef, AnchorSink } from "../util/types.ts"
import type { TurnstileConfig } from "../util/types.ts"
import type { JournalStore } from "./store.ts"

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
  return abs(env.XDG_DATA_HOME) ?? path.join(homeFromEnv(env), ".local/share")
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
 * before the metrics home became harness-neutral). Migration-discovery
 * source only: the migration engine walks this tree so journals written
 * by an older install are converted into the database; nothing writes
 * here and no read surface opens it.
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
 * Resolves the user's home directory from an environment: an absolute
 * `HOME` value wins; anything else (unset, empty, or relative) falls back
 * to the OS home, so the result is never relative.
 * @param env Environment to consult.
 * @returns The absolute home directory.
 */
export function homeFromEnv(env: Record<string, string | undefined>): string {
  return env.HOME !== undefined && path.isAbsolute(env.HOME) ? env.HOME : os.homedir()
}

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
  return path.join(homeFromEnv(env), ".turnstile")
}

/** The database file name inside the turnstile home: one shared database
 * per home, with the harness carried as a data key on every row. */
export const DATABASE_FILE_NAME = "turnstile.db"

/**
 * Resolves the turnstile home the journal database lives at: an absolute
 * resolved-config `home` wins; anything else falls back to the
 * env-resolved default. Shared by the journaler factory and the startup
 * guards, so both inspect the same database.
 * @param config The resolved plugin configuration.
 * @param env Environment consulted when `config.home` is not absolute.
 * @returns The absolute turnstile home directory.
 */
export function resolveDbHome(
  config: TurnstileConfig,
  env: Record<string, string | undefined> = process.env,
): string {
  return path.isAbsolute(config.home) ? config.home : defaultTurnstileHome(env)
}

/** One parsed journal entry (a JSON object line). */
export type JournalEntry = Record<string, unknown>

/** The harness data key the OpenCode adapter's rows carry. */
export const OPENCODE_HARNESS = "opencode"
/** The harness data key the Claude Code adapter's rows carry. */
export const CLAUDE_CODE_HARNESS = "claude-code"
/** The known adapter set: the only valid harness data keys. */
export const KNOWN_HARNESSES: readonly string[] = [OPENCODE_HARNESS, CLAUDE_CODE_HARNESS]
/** The environment variable an out-of-plugin writer declares its harness with. */
export const HARNESS_ENV_KEY = "TURNSTILE_HARNESS"

/**
 * Builds the one unknown-harness error both resolution paths throw: the
 * `TURNSTILE_HARNESS` environment variable and the explicit factory
 * argument. One message source keeps the two paths' failures identical, and
 * the wording names both paths so it stays accurate whichever carried the
 * bad value.
 * @param value The rejected harness value.
 * @returns The error to throw.
 */
function unknownHarnessError(value: string): Error {
  return new Error(
    `unknown harness "${value}": must be one of: ${KNOWN_HARNESSES.join(", ")} ` +
      `(set ${HARNESS_ENV_KEY} or pass the harness argument)`,
  )
}

/**
 * Resolves the harness override an out-of-plugin writer declares through the
 * environment (see {@link HARNESS_ENV_KEY}): unset or empty means no
 * override, a known harness data key is returned, and an unknown value
 * throws so a typo cannot silently key rows to the wrong adapter partition.
 * @param env Environment to consult.
 * @returns The declared harness data key, or undefined when unset or empty.
 * @throws When the value is neither empty nor a known harness data key.
 */
export function resolveHarnessOverride(
  env: Record<string, string | undefined>,
): string | undefined {
  const declared = env[HARNESS_ENV_KEY]
  if (declared === undefined || declared === "") return undefined
  if (!KNOWN_HARNESSES.includes(declared)) throw unknownHarnessError(declared)
  return declared
}

/** Telemetry writer injected into the state, gate, and wiring layers. */
export interface Journaler {
  /** Absolute path of the journal database file (display surfaces). */
  journalPath: string
  /** The harness data key this journaler writes and reads under ('opencode'
   *  or 'claude-code'): the scope its reads select and its appends stamp. */
  readonly harness: string
  /** The storage port the journaler is built over, for consumers that read
   *  or write persistence directly (the session-end verify fold, the
   *  session-state anchor sink). Every consumer stays on this port type;
   *  nothing above the adapter sees the raw engine handle. */
  readonly store: JournalStore
  /**
   * Appends one structured entry to the journal, timestamped. Fail-open: a
   * database error drops the write, latches the degradation, and counts it
   * in the persisted dropped-write counter; it never throws.
   * @param entry The journal entry; a `ts` field is prepended.
   */
  journal(entry: Record<string, unknown>): void
  /**
   * Optional listener invoked after a `journal()` append whose entry type is
   * in `STATE_CHANGE_ENTRY_TYPES` (the `gate`/`plan`/`verdict` families the
   * evidence bundle's green rule reads). The wiring marks the parent task's
   * evidence bundle dirty with it. Contract: must not throw and must not
   * journal (the caller is mid-append); a violated no-throw contract is
   * contained by the caller (the throw is journaled as an `error` row and
   * the append itself is never lost). Invoked outside the write unit, so
   * a slow listener never holds the database lock.
   */
  onStateChange?: (sessionID: string) => void
  /**
   * Records one trace event row (unchained diagnostics, separate from the
   * chained journal entries). No-op when the config disables the trace.
   * @param agent The acting agent label (e.g. `orchestrator`, `reviewer`).
   * @param event The event kind (e.g. `dispatch`, `gate`, `verdict`).
   * @param detail Free-form event detail, truncated to 200 characters.
   * @param sessionID Optional session ID attributed to the event.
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
   * Closes the current partial epoch on every family this journaler wrote
   * to, re-queues committed-but-unanchored epoch refs (the stranded-ref
   * heal: a writer killed between an epoch close and its publish is healed
   * by the next publish path, witnessed by the `anchors` table when a
   * `session-state` sink is bound), and fire-and-forget publishes all
   * pending anchor refs to the bound sinks. Fail-open: sink rejections
   * journal `{type:"error", error:"anchor-publish: …"}` and never throw.
   * No-op when tamper evidence is disabled.
   * @param trigger What fired the anchor (task completion or session end).
   * @param _sessionID The parent session ID, when known (reserved for
   *     per-session attribution; unused today).
   */
  anchor(trigger: "task-complete" | "session-end", _sessionID?: string): void
  /**
   * Awaitable variant of {@link anchor} for callers that must observe the
   * publish completion before acting on the journal state (the session-end
   * verify runs after this resolves so freshly published refs count as
   * anchored). Same heal and fail-open contract: sink rejections journal
   * `{type:"error", error:"anchor-publish: …"}` and never throw. No-op when
   * tamper evidence is disabled.
   * @param trigger What fired the anchor (task completion or session end).
   * @param _sessionID The parent session ID, when known (reserved for
   *     per-session attribution; unused today).
   */
  anchorAsync(trigger: "task-complete" | "session-end", _sessionID?: string): Promise<void>
  /**
   * Queues anchor refs whose write units have already committed; the next
   * `anchor`/`anchorAsync` publishes them to the bound sinks together with
   * the journaler's own pending refs. For persistence consumers that close
   * an epoch outside the journaler's append path (the retention cut): a
   * committed epoch whose ref is never published folds verify red, so the
   * closer must hand the ref to a publisher. Queueing is in-memory state on
   * this journaler instance; a crash after the commit but before the
   * publish leaves the epoch unanchored until the next publish path's heal
   * re-queues it from the committed `chain-epoch` row (the same window the
   * fan-out's own closes have).
   * @param refs The committed epoch refs to queue, in close order.
   */
  queueAnchorRefs(refs: ReadonlyArray<AnchorRef>): void
}

/**
 * A {@link Journaler} that also carries the publish-only anchor drain: the
 * DB journaler's operation for short-lived writers (the Claude Code hook
 * shim) whose epoch cadence closes epochs inline. Declared as a separate
 * extension so hand-rolled `Journaler` doubles (tests, plain deps) stay
 * valid without stubbing a method they never call.
 */
export interface AnchorDrainJournaler extends Journaler {
  /**
   * Publishes the pending anchor refs to the bound sinks without closing
   * any partial epoch (no-op when tamper evidence is disabled). First
   * re-queues committed-but-unanchored epoch refs (the stranded-ref heal,
   * witnessed by the `anchors` table when a `session-state` sink is
   * bound). The drain for short-lived writers whose epoch cadence closes
   * epochs inline: a caller that force-closed would anchor per invocation
   * instead of per cadence. Resolves once every publish settled;
   * rejections are journaled, never thrown.
   * @param journal The journaler's append (for fail-open error rows).
   */
  drainAnchorsAsync(journal: (entry: Record<string, unknown>) => void): Promise<void>
}

/** Options for {@link createJournalerForConfig}. */
export interface JournalerOptions {
  /** Overrides the database's `busy_timeout` pragma (milliseconds); the
   * schema default is 5000. A caller with its own wall-clock budget for
   * journal writes passes it here so a contended database gives up within
   * the budget instead of the default. */
  busyTimeoutMs?: number
}

/**
 * Creates the journaler from the resolved config: resolves the turnstile
 * home (an absolute `config.home` wins; anything else falls back to the
 * env-resolved default), opens the one database per home, and builds the DB
 * journaler over its storage port. There is no backend dispatch: one
 * implementation. Lifetime decision: the opened database handle is kept for
 * the process lifetime and never exposed for closing; a caller that needs a
 * shorter-lived journaler (per-invocation hook wiring) must revisit this
 * factory first.
 * @param config The resolved plugin configuration.
 * @param env Environment consulted when `config.home` is not absolute.
 * @param harness The harness data key naming the calling adapter's family
 *     root ('opencode' or 'claude-code'). Optional: when omitted, the
 *     `TURNSTILE_HARNESS` environment variable is consulted, and the
 *     OpenCode side stays the final default. The fully-resolved value is
 *     validated against the known adapter set and an unknown value throws,
 *     whichever path carried it. Out-of-plugin writers (scripts,
 *     subagent one-liners) set `TURNSTILE_HARNESS` so their rows key to the
 *     session's harness instead of silently landing under 'opencode'.
 * @param options Open options (the busy-timeout override).
 * @returns The DB-backed journaler, carrying the publish-only anchor drain.
 * @throws When the resolved harness is not a known harness data key.
 */
export function createJournalerForConfig(
  config: TurnstileConfig,
  env: Record<string, string | undefined> = process.env,
  harness?: string,
  options: JournalerOptions = {},
): AnchorDrainJournaler {
  const resolvedHarness = harness ?? resolveHarnessOverride(env) ?? OPENCODE_HARNESS
  if (!KNOWN_HARNESSES.includes(resolvedHarness)) throw unknownHarnessError(resolvedHarness)
  const dbPath = path.join(resolveDbHome(config, env), DATABASE_FILE_NAME)
  const opened = openDatabase(dbPath, { busyTimeoutMs: options.busyTimeoutMs })
  return createDbJournaler({
    store: opened.store,
    dbPath,
    harness: resolvedHarness,
    trace: config.trace,
    tamper: {
      enabled: config.tamperEvidence.enabled,
      epochEntries: config.tamperEvidence.epochEntries,
    },
  })
}
