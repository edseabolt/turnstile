/**
 * @fileoverview Cross-platform per-`sessionKey` state lock: an `O_EXCL`
 * pidfile with `kill(pid, 0)` liveness. The protocol works on Linux, macOS,
 * and Windows (`fs.linkSync` and `process.kill(pid, 0)` are portable; on
 * Windows `EPERM` means a live process the caller may not signal). The steal
 * bound is liveness, never age: a live holder is never stolen no matter how
 * long it holds the lock, so the bound is sized against the worst-case
 * critical section (a multi-MB generation-0 snapshot rewrite), not a fixed
 * staleness window. A dead or unparseable holder is stolen on the first
 * contended acquire. Known limit: pid recycling can make a dead holder's pid
 * look alive; the pidfile lives beside the per-session sink, so it scopes
 * with the session. Fail-open by contract: an unexpected lock state yields
 * `held: false` instead of throwing.
 */

import * as fs from "node:fs"
import { randomUUID } from "node:crypto"

/** Filesystem seams the pidfile lock needs (injected for tests). */
export interface PidfileFs {
  /** Atomically creates `file` with `content`; throws when it exists. */
  createExcl(file: string, content: string): void
  /** Reads the file's text, or `null` when it is missing or unreadable. */
  readText(file: string): string | null
  /** Removes the file; throws on failure. */
  unlink(file: string): void
}

/** The dependencies of one pidfile lock holder (injected for tests). */
export interface PidfileLockDeps {
  /** The filesystem seams. */
  fs: PidfileFs
  /** Whether the given pid belongs to a live process. */
  pidAlive(pid: number): boolean
  /** The calling process's pid, written into the pidfile. */
  pid: number
}

/** The outcome of one acquisition attempt. */
export interface PidfileLockResult {
  /** True when the lock was held and the critical section ran. */
  held: boolean
  /** True when a dead or unparseable holder was stolen to acquire. */
  stoleStale: boolean
  /** True when the create failed with a non-`EEXIST` errno (protocol unavailable). */
  unavailable?: boolean
  /** The errno code of the failed create (set with `unavailable`). */
  code?: string
}

/**
 * The production filesystem seams: the pidfile is created atomically with
 * its content by writing a unique temp file and hard-linking it into place
 * (`linkSync` fails with `EEXIST` when the target exists), so a concurrent
 * acquirer never observes an empty pidfile and steals a live holder.
 * @returns The filesystem seams backed by the real filesystem.
 */
export function realPidfileFs(): PidfileFs {
  return {
    createExcl(file: string, content: string): void {
      const tmp = `${file}.${randomUUID()}.tmp`
      try {
        fs.writeFileSync(tmp, content)
        fs.linkSync(tmp, file)
      } finally {
        fs.rmSync(tmp, { force: true })
      }
    },
    readText(file: string): string | null {
      try {
        return fs.readFileSync(file, "utf8")
      } catch {
        return null
      }
    },
    unlink(file: string): void {
      fs.unlinkSync(file)
    },
  }
}

/**
 * Classifies a `kill(pid, 0)` failure: `EPERM` means the process exists but
 * the caller may not signal it (the Windows case), so it is alive; anything
 * else (notably `ESRCH`) means dead.
 * @param e The thrown error.
 * @returns Whether the failed probe still implies a live process.
 */
export function isAliveErrno(e: unknown): boolean {
  return (e as NodeJS.ErrnoException).code === "EPERM"
}

/**
 * The production liveness probe: `kill(pid, 0)` signals nothing but reports
 * reachability.
 * @param pid The pid to probe.
 * @returns Whether the pid belongs to a live process.
 */
export function pidIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return isAliveErrno(e)
  }
}

/**
 * Builds the production lock deps for the calling process.
 * @returns The deps backed by the real filesystem and process.
 */
export function realPidfileLockDeps(): PidfileLockDeps {
  return { fs: realPidfileFs(), pidAlive: pidIsAlive, pid: process.pid }
}

/**
 * Parses a pidfile's text into its holder pid. Anything that is not a JSON
 * object carrying a positive integer pid is unparseable. Exported for the
 * migration engine's legacy-process probe (the one consumer outside the
 * lock protocol).
 * @param text The pidfile text (may be `null` when unreadable).
 * @returns The holder pid, or `null` when unparseable.
 */
export function readHolderPid(text: string | null): number | null {
  if (text === null) return null
  try {
    const v: unknown = JSON.parse(text)
    if (typeof v !== "object" || v === null) return null
    const pid = (v as Record<string, unknown>)["pid"]
    return typeof pid === "number" && Number.isInteger(pid) && pid > 0 ? pid : null
  } catch {
    return null
  }
}

/**
 * Creates the pidfile once, classifying the outcome: success, contention
 * (`EEXIST`), or an unavailable protocol (any other errno, e.g. `ENOSYS` on
 * filesystems without hardlink support).
 * @param file The pidfile path.
 * @param deps The lock deps.
 * @returns The outcome, or `"exists"` when the pidfile already exists.
 */
function createOrClassify(
  file: string,
  deps: PidfileLockDeps,
  stoleStale: boolean,
): PidfileLockResult | "exists" {
  try {
    deps.fs.createExcl(file, JSON.stringify({ pid: deps.pid }))
    return { held: true, stoleStale }
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code
    if (code === "EEXIST") return "exists"
    return { held: false, stoleStale: false, unavailable: true, code }
  }
}

/**
 * Makes one acquisition attempt: create the pidfile atomically; on `EEXIST`
 * steal a dead or unparseable holder once (unlink, one create retry). A live
 * holder is never stolen. A non-`EEXIST` create failure is reported as
 * `unavailable` (the protocol itself does not work here); other unexpected
 * errors (an unstealable stale file) throw to the caller's fail-open catch.
 * @param file The pidfile path.
 * @param deps The lock deps.
 * @returns The attempt outcome.
 */
function attemptAcquire(file: string, deps: PidfileLockDeps): PidfileLockResult {
  const first = createOrClassify(file, deps, false)
  if (first !== "exists") return first
  const holder = readHolderPid(deps.fs.readText(file))
  if (holder !== null && deps.pidAlive(holder)) return { held: false, stoleStale: false }
  deps.fs.unlink(file)
  const second = createOrClassify(file, deps, true)
  if (second !== "exists") return second
  return { held: false, stoleStale: false }
}

/**
 * Acquires the pidfile lock, stealing only a dead or unparseable holder.
 * Fails open: an unexpected lock state returns `{ held: false }` instead of
 * throwing, and the caller degrades to its unlocked path. Contention with a
 * live holder is reported as not held; the budgeted retry loop lives in
 * `lock-acquire.ts`.
 * @param file The pidfile path.
 * @param deps The lock deps.
 * @returns Whether the lock was held and whether a stale holder was stolen.
 */
export function acquirePidfileLock(file: string, deps: PidfileLockDeps): PidfileLockResult {
  try {
    return attemptAcquire(file, deps)
  } catch {
    return { held: false, stoleStale: false }
  }
}

/**
 * Releases the pidfile lock: unlinks the file only when it still names the
 * calling pid, so a holder that was stolen-and-replaced never removes the
 * new holder's file. Fail-open: a failed release is swallowed (the file is
 * left for the next dead-holder steal).
 * @param file The pidfile path.
 * @param deps The lock deps.
 */
export function releasePidfileLock(file: string, deps: PidfileLockDeps): void {
  try {
    if (readHolderPid(deps.fs.readText(file)) !== deps.pid) return
    deps.fs.unlink(file)
  } catch {
    // a failed release cannot break the caller
  }
}
