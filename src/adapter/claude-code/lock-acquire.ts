/**
 * @fileoverview The Claude Code lock boundary: platform dispatch over the
 * pidfile protocol (Linux, macOS, Windows) with a shim-budgeted retry loop.
 * An unsupported platform fails open without running the critical section.
 * A budget overrun also fails open and journals a `lock-overrun` telemetry
 * row through the injected callback. A create failure that is not contention
 * (a non-`EEXIST` errno, e.g. a filesystem without hardlink support) means
 * the protocol itself cannot work: the loop is skipped and a distinct
 * `lock-unavailable` row is journaled instead of retrying a doomed create.
 * Fail-open by contract: the lock never
 * throws; only the critical section's own errors propagate, after release.
 */

import { acquirePidfileLock, realPidfileLockDeps, releasePidfileLock } from "./lock-pidfile.ts"
import type { PidfileLockDeps, PidfileLockResult } from "./lock-pidfile.ts"

/** Telemetry row recorded when lock acquisition exceeds its budget. */
export interface LockOverrunRow {
  type: "lock-overrun"
  /** The budget that was exceeded, in milliseconds. */
  budgetMs: number
}

/** Telemetry row recorded when the platform has no lock protocol. */
export interface LockUnsupportedRow {
  type: "lock-unsupported"
  /** The platform the shim ran on. */
  platform: string
}

/** Telemetry row recorded when the lock protocol cannot work at all. */
export interface LockUnavailableRow {
  type: "lock-unavailable"
  /** The non-`EEXIST` errno reported by the failed create. */
  code: string
}

/** The platforms the pidfile protocol supports. */
const SUPPORTED_PLATFORMS: ReadonlySet<string> = new Set(["linux", "darwin", "win32"])

/** Default acquisition budget: the shim's default wall-clock ceiling. */
export const DEFAULT_CC_LOCK_BUDGET_MS = 5000

/** Sleep between acquisition retries. */
const RETRY_BACKOFF_MS = 25

/** The lock options a caller can tune (all injected for tests). */
export interface CcLockOptions {
  /** Max milliseconds to retry a contended lock before failing open. */
  budgetMs?: number
  /** Overrides `process.platform` (tests pin all dispatch branches). */
  platform?: NodeJS.Platform
  /** Overrides the production lock deps (tests inject fs and liveness). */
  deps?: PidfileLockDeps
  /** Called once when the budget is overrun (journals the telemetry row). */
  onOverrun?: (row: LockOverrunRow) => void
  /** Called once when the platform has no lock protocol. */
  onUnsupported?: (row: LockUnsupportedRow) => void
  /** Called once when the create fails with a non-`EEXIST` errno. */
  onUnavailable?: (row: LockUnavailableRow) => void
  /** Overrides the retry sleep (tests inject a throwing sleep). */
  sleepFn?: (ms: number) => void
}

/**
 * Blocks synchronously for `ms` milliseconds. The lock protocol is
 * synchronous (callers persist with `fs.writeFileSync`), so the retry wait
 * parks the thread via `Atomics.wait` instead of a timer.
 * @param ms The milliseconds to wait.
 */
function defaultSleep(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

/**
 * Resolves the pidfile path guarding a sink file: `<file>.pidlock`. The
 * suffix is distinct from the rotation mutex's `<file>.lock` directory so
 * the two protocols never collide on the same sink.
 * @param file The guarded sink file path.
 * @returns The pidfile path.
 */
export function ccPidlockPath(file: string): string {
  return `${file}.pidlock`
}

/**
 * Runs `fn` while holding the per-`sessionKey` state lock. Dispatches on
 * `process.platform`: the pidfile protocol on Linux, macOS, and Windows;
 * any other platform fails open without running `fn`. A contended lock is
 * retried until the budget is spent, then fails open with an overrun
 * notification. A non-contention create failure (protocol unavailable) fails
 * open immediately with an unavailable notification, without retrying. An
 * exception from `fn` propagates after release.
 * @param file The guarded sink file path.
 * @param opts The lock options (budget, platform, deps, telemetry seams).
 * @param fn The critical-section body.
 * @returns Whether the lock was held and whether a stale holder was stolen.
 */
export function withCcLock(file: string, opts: CcLockOptions, fn: () => void): PidfileLockResult {
  const platform = opts.platform ?? process.platform
  if (!SUPPORTED_PLATFORMS.has(platform)) {
    opts.onUnsupported?.({ type: "lock-unsupported", platform })
    return { held: false, stoleStale: false }
  }
  const deps = opts.deps ?? realPidfileLockDeps()
  const budgetMs = opts.budgetMs ?? DEFAULT_CC_LOCK_BUDGET_MS
  const deadline = Date.now() + budgetMs
  const sleep = opts.sleepFn ?? defaultSleep
  for (;;) {
    const res = acquirePidfileLock(ccPidlockPath(file), deps)
    if (res.held) {
      try {
        fn()
      } finally {
        releasePidfileLock(ccPidlockPath(file), deps)
      }
      return res
    }
    if (res.unavailable) {
      opts.onUnavailable?.({ type: "lock-unavailable", code: res.code ?? "unknown" })
      return res
    }
    if (Date.now() >= deadline) {
      opts.onOverrun?.({ type: "lock-overrun", budgetMs })
      return { held: false, stoleStale: false }
    }
    try {
      sleep(RETRY_BACKOFF_MS)
    } catch {
      // the sleep must never escape the lock (e.g. Atomics.wait disallowed):
      // degrade to the same fail-open overrun path
      opts.onOverrun?.({ type: "lock-overrun", budgetMs })
      return { held: false, stoleStale: false }
    }
  }
}
