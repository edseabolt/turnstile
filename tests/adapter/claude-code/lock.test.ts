/**
 * @fileoverview Tests for the Claude Code per-platform lock: the pidfile
 * protocol's O_EXCL create and kill(pid, 0) liveness, steal only on a dead
 * or unparseable holder, release ownership, the platform dispatch (Linux,
 * macOS, Windows supported; anything else fails open), the budget-bounded
 * retry loop, and the overrun fail-open telemetry row.
 */

import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, describe, test } from "node:test"
import {
  acquirePidfileLock,
  pidIsAlive,
  realPidfileFs,
  releasePidfileLock,
} from "../../../src/adapter/claude-code/lock-pidfile.ts"
import type { PidfileFs, PidfileLockDeps } from "../../../src/adapter/claude-code/lock-pidfile.ts"
import { ccPidlockPath, withCcLock } from "../../../src/adapter/claude-code/lock-acquire.ts"
import type {
  LockOverrunRow,
  LockUnavailableRow,
  LockUnsupportedRow,
} from "../../../src/adapter/claude-code/lock-acquire.ts"
import { isAliveErrno } from "../../../src/adapter/claude-code/lock-pidfile.ts"

/** Builds a temp directory cleaned up after the suite. */
function makeTempDir(): string {
  return mkdtempSync(join(tmpdir(), "turnstile-cc-lock-"))
}

const tempDirs: string[] = []
after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true })
})

/** A pid that is always alive: this test process itself. */
const LIVE_PID = process.pid

/** A pid that is always dead under the probe. */
const DEAD_PID = 999_999_999

/**
 * Builds lock deps over the real filesystem with a fixed holder pid and a
 * controllable liveness probe.
 * @param pid The pid written into the pidfile on acquire.
 * @param alive The liveness probe (defaults to live for the test pid).
 * @returns The lock deps.
 */
function makeDeps(
  pid: number,
  alive: (p: number) => boolean = (p) => p === LIVE_PID,
): PidfileLockDeps {
  return { fs: realPidfileFs(), pidAlive: alive, pid }
}

/**
 * Builds a fully in-memory filesystem whose createExcl fails with EEXIST
 * once a file exists, mirroring the real O_EXCL semantics.
 * @returns The fake filesystem and its recorded state.
 */
function makeFakeFs(): PidfileFs & { files: Map<string, string> } {
  const files = new Map<string, string>()
  return {
    files,
    createExcl(file: string, content: string): void {
      if (files.has(file)) {
        const e = new Error("exists") as NodeJS.ErrnoException
        e.code = "EEXIST"
        throw e
      }
      files.set(file, content)
    },
    readText(file: string): string | null {
      return files.get(file) ?? null
    },
    unlink(file: string): void {
      if (!files.delete(file)) throw new Error("missing")
    },
  }
}

/** Reads a pidfile's holder pid through the real filesystem. */
function holderPid(file: string): number {
  return (JSON.parse(readFileSync(file, "utf8")) as { pid: number }).pid
}

describe("pidfile acquisition", () => {
  test("a free lock is acquired and the pidfile names the holder", () => {
    const dir = makeTempDir()
    tempDirs.push(dir)
    const file = join(dir, "sess-1.jsonl")
    const res = acquirePidfileLock(ccPidlockPath(file), makeDeps(LIVE_PID))
    assert.deepEqual(res, { held: true, stoleStale: false })
    assert.equal(holderPid(ccPidlockPath(file)), LIVE_PID)
  })

  test("a live holder is never stolen", () => {
    const dir = makeTempDir()
    tempDirs.push(dir)
    const lock = ccPidlockPath(join(dir, "sess-1.jsonl"))
    assert.equal(acquirePidfileLock(lock, makeDeps(LIVE_PID)).held, true)
    const res = acquirePidfileLock(lock, {
      fs: realPidfileFs(),
      pidAlive: () => true,
      pid: DEAD_PID,
    })
    assert.equal(res.held, false)
    assert.equal(holderPid(lock), LIVE_PID) // the live holder's file is intact
  })

  test("a dead holder is stolen and the pidfile is rewritten", () => {
    const dir = makeTempDir()
    tempDirs.push(dir)
    const lock = ccPidlockPath(join(dir, "sess-1.jsonl"))
    assert.equal(acquirePidfileLock(lock, makeDeps(DEAD_PID)).held, true)
    const res = acquirePidfileLock(lock, makeDeps(LIVE_PID))
    assert.deepEqual(res, { held: true, stoleStale: true })
    assert.equal(holderPid(lock), LIVE_PID)
  })

  test("an unparseable holder is stolen", () => {
    const dir = makeTempDir()
    tempDirs.push(dir)
    const lock = ccPidlockPath(join(dir, "sess-1.jsonl"))
    const fs = realPidfileFs()
    fs.createExcl(lock, "not json")
    const res = acquirePidfileLock(lock, makeDeps(LIVE_PID))
    assert.deepEqual(res, { held: true, stoleStale: true })
    assert.equal(holderPid(lock), LIVE_PID)
  })

  test("an unexpected create failure fails open instead of throwing", () => {
    const fs = makeFakeFs()
    fs.createExcl("lock", "{}")
    const broken: PidfileFs = {
      ...fs,
      createExcl(): void {
        const e = new Error("denied") as NodeJS.ErrnoException
        e.code = "EACCES"
        throw e
      },
    }
    const res = acquirePidfileLock("lock", { fs: broken, pidAlive: () => false, pid: 1 })
    assert.deepEqual(res, {
      held: false,
      stoleStale: false,
      unavailable: true,
      code: "EACCES",
    })
  })

  test("a steal that loses the re-create race fails open", () => {
    const fs = makeFakeFs()
    fs.createExcl("lock", JSON.stringify({ pid: DEAD_PID }))
    let calls = 0
    const racy: PidfileFs = {
      ...fs,
      createExcl(file: string, content: string): void {
        calls++
        if (calls === 2) {
          const e = new Error("exists") as NodeJS.ErrnoException
          e.code = "EEXIST"
          throw e
        }
        fs.createExcl(file, content)
      },
    }
    const res = acquirePidfileLock("lock", { fs: racy, pidAlive: () => false, pid: 1 })
    assert.deepEqual(res, { held: false, stoleStale: false })
  })
})

describe("pidfile release", () => {
  test("the holder's release removes the pidfile", () => {
    const dir = makeTempDir()
    tempDirs.push(dir)
    const lock = ccPidlockPath(join(dir, "sess-1.jsonl"))
    const deps = makeDeps(LIVE_PID)
    acquirePidfileLock(lock, deps)
    releasePidfileLock(lock, deps)
    assert.equal(realPidfileFs().readText(lock), null)
  })

  test("a stolen-out holder never removes the new holder's file", () => {
    const dir = makeTempDir()
    tempDirs.push(dir)
    const lock = ccPidlockPath(join(dir, "sess-1.jsonl"))
    const oldHolder = makeDeps(DEAD_PID)
    acquirePidfileLock(lock, oldHolder)
    const newHolder = makeDeps(LIVE_PID)
    acquirePidfileLock(lock, newHolder)
    releasePidfileLock(lock, oldHolder)
    assert.equal(holderPid(lock), LIVE_PID)
  })

  test("a failed release is swallowed", () => {
    const fs = makeFakeFs()
    fs.createExcl("lock", JSON.stringify({ pid: 1 }))
    const throwing: PidfileFs = {
      ...fs,
      unlink(): void {
        throw new Error("busy")
      },
    }
    releasePidfileLock("lock", { fs: throwing, pidAlive: () => true, pid: 1 })
    assert.equal(fs.files.get("lock"), JSON.stringify({ pid: 1 }))
  })

  test("a release with no readable pidfile is a no-op", () => {
    const dir = makeTempDir()
    tempDirs.push(dir)
    releasePidfileLock(ccPidlockPath(join(dir, "sess-1.jsonl")), makeDeps(LIVE_PID))
  })
})

describe("liveness probe", () => {
  test("the test process itself is alive", () => {
    assert.equal(pidIsAlive(process.pid), true)
  })

  test("an unreachable pid is dead", () => {
    assert.equal(pidIsAlive(999_999_999), false)
  })

  test("EPERM means alive but not signalable", () => {
    assert.equal(isAliveErrno({ code: "EPERM" }), true)
    assert.equal(isAliveErrno({ code: "ESRCH" }), false)
  })
})

describe("holder pid parsing", () => {
  test("only a positive integer pid parses", () => {
    const fs = makeFakeFs()
    const cases: Array<[string]> = [
      [JSON.stringify({ pid: 5 })],
      [JSON.stringify({ pid: 0 })],
      [JSON.stringify({ pid: -3 })],
      [JSON.stringify({ pid: "5" })],
      [JSON.stringify({})],
      ["null"],
      ["[1]"],
      ["not json"],
    ]
    // every malformed pid is unparseable, so the holder is stolen
    for (const [text] of cases) {
      fs.files.set("lock", text)
      const res = acquirePidfileLock("lock", { fs, pidAlive: () => false, pid: 7 })
      assert.equal(res.held, true, text)
      assert.equal(res.stoleStale, true, text)
      fs.unlink("lock")
    }
    // a parsed, live holder is never stolen
    fs.files.set("lock", JSON.stringify({ pid: 5 }))
    const res = acquirePidfileLock("lock", { fs, pidAlive: (p) => p === 5, pid: 7 })
    assert.equal(res.held, false)
  })
})

describe("platform dispatch", () => {
  test("linux, darwin, and win32 all run the pidfile protocol", () => {
    for (const platform of ["linux", "darwin", "win32"] as const) {
      const dir = makeTempDir()
      tempDirs.push(dir)
      const file = join(dir, "sess-1.jsonl")
      let ran = false
      const res = withCcLock(file, { platform, deps: makeDeps(LIVE_PID) }, () => {
        ran = true
        assert.equal(holderPid(ccPidlockPath(file)), LIVE_PID, platform)
      })
      assert.deepEqual(res, { held: true, stoleStale: false }, platform)
      assert.equal(ran, true, platform)
    }
  })

  test("an unsupported platform fails open without running the body", () => {
    const unsupported: LockUnsupportedRow[] = []
    let ran = false
    const res = withCcLock(
      "unused.jsonl",
      {
        platform: "sunos" as NodeJS.Platform,
        onUnsupported: (row) => unsupported.push(row),
      },
      () => {
        ran = true
      },
    )
    assert.deepEqual(res, { held: false, stoleStale: false })
    assert.equal(ran, false)
    assert.deepEqual(unsupported, [{ type: "lock-unsupported", platform: "sunos" }])
  })
})

describe("budgeted acquire", () => {
  test("an overrun fails open, skips the body, and journals the row", () => {
    const dir = makeTempDir()
    tempDirs.push(dir)
    const lock = ccPidlockPath(join(dir, "sess-1.jsonl"))
    acquirePidfileLock(lock, makeDeps(LIVE_PID)) // a live holder blocks
    const rows: LockOverrunRow[] = []
    let ran = false
    const res = withCcLock(
      join(dir, "sess-1.jsonl"),
      {
        budgetMs: 0,
        deps: { fs: realPidfileFs(), pidAlive: () => true, pid: DEAD_PID },
        onOverrun: (row) => rows.push(row),
      },
      () => {
        ran = true
      },
    )
    assert.deepEqual(res, { held: false, stoleStale: false })
    assert.equal(ran, false)
    assert.deepEqual(rows, [{ type: "lock-overrun", budgetMs: 0 }])
  })

  test("a non-EEXIST create failure is unavailable: no retry, body skipped", () => {
    const broken: PidfileFs = {
      createExcl(): void {
        const e = new Error("no links") as NodeJS.ErrnoException
        e.code = "ENOSYS"
        throw e
      },
      readText(): string | null {
        return null
      },
      unlink(): void {},
    }
    let calls = 0
    const counting: PidfileFs = {
      ...broken,
      createExcl(file: string, content: string): void {
        calls++
        broken.createExcl(file, content)
      },
    }
    const unavailable: LockUnavailableRow[] = []
    let ran = false
    const res = withCcLock(
      "sink.jsonl",
      {
        budgetMs: 5000,
        deps: { fs: counting, pidAlive: () => true, pid: 7 },
        onUnavailable: (row) => unavailable.push(row),
      },
      () => {
        ran = true
      },
    )
    assert.deepEqual(res, {
      held: false,
      stoleStale: false,
      unavailable: true,
      code: "ENOSYS",
    })
    assert.equal(calls, 1) // one doomed create, no retry loop
    assert.equal(ran, false)
    assert.deepEqual(unavailable, [{ type: "lock-unavailable", code: "ENOSYS" }])
  })

  test("a throwing sleep degrades to the overrun path instead of escaping", () => {
    const fs = makeFakeFs()
    fs.createExcl("sink.jsonl.pidlock", JSON.stringify({ pid: 5 }))
    const rows: LockOverrunRow[] = []
    let ran = false
    const res = withCcLock(
      "sink.jsonl",
      {
        budgetMs: 500,
        deps: { fs, pidAlive: (p) => p === 5, pid: 7 },
        onOverrun: (row) => rows.push(row),
        sleepFn: () => {
          throw new Error("atomics disallowed")
        },
      },
      () => {
        ran = true
      },
    )
    assert.deepEqual(res, { held: false, stoleStale: false })
    assert.equal(ran, false)
    assert.deepEqual(rows, [{ type: "lock-overrun", budgetMs: 500 }])
  })

  test("a codeless create failure reports an unknown errno without a callback", () => {
    const broken: PidfileFs = {
      createExcl(): void {
        throw new Error("no errno")
      },
      readText(): string | null {
        return null
      },
      unlink(): void {},
    }
    const rows: LockUnavailableRow[] = []
    const res = withCcLock(
      "sink.jsonl",
      {
        budgetMs: 5000,
        deps: { fs: broken, pidAlive: () => true, pid: 7 },
        onUnavailable: (row) => rows.push(row),
      },
      () => {},
    )
    assert.deepEqual(res, {
      held: false,
      stoleStale: false,
      unavailable: true,
      code: undefined,
    })
    assert.deepEqual(rows, [{ type: "lock-unavailable", code: "unknown" }])
  })

  test("a lock freed mid-budget is acquired on retry", () => {
    const fs = makeFakeFs()
    fs.createExcl("sink.jsonl.pidlock", JSON.stringify({ pid: DEAD_PID }))
    let calls = 0
    const freeing: PidfileFs = {
      ...fs,
      createExcl(file: string, content: string): void {
        calls++
        if (calls === 1) {
          fs.unlink(file)
          const e = new Error("exists") as NodeJS.ErrnoException
          e.code = "EEXIST"
          throw e
        }
        fs.createExcl(file, content)
      },
    }
    const res = withCcLock(
      "sink.jsonl",
      { budgetMs: 500, deps: { fs: freeing, pidAlive: () => true, pid: 7 } },
      () => {},
    )
    assert.deepEqual(res, { held: true, stoleStale: false })
  })

  test("a body error propagates after release", () => {
    const dir = makeTempDir()
    tempDirs.push(dir)
    const file = join(dir, "sess-1.jsonl")
    assert.throws(
      () =>
        withCcLock(file, { deps: makeDeps(LIVE_PID) }, () => {
          throw new Error("boom")
        }),
      /boom/,
    )
    assert.equal(realPidfileFs().readText(ccPidlockPath(file)), null)
  })
})
