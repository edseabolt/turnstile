/**
 * @fileoverview Live gate posture tests: the journaler wrap arms a pending
 * posture on every journaled gate-state transition, and the context surface
 * consumes it one-shot into the next primary turn. Unit cases cover the
 * wrapper branches (transition hit/miss, non-string session id, throwing arm
 * journaled via the original journaler, unresolved parent no-op, delegation)
 * and the pending state; end-to-end cases via the fake host cover arming
 * through a real prompt-admitted transition, the one-shot consume, the mode
 * resolution (armed / dormant / suspended), the skip matrix precedence, and
 * the fail-open append.
 */

import { test } from "node:test"
import assert from "node:assert/strict"

import { turnstile } from "../../opencode/turnstile.ts"
import type { Journaler } from "../../src/journal/journal.ts"
import {
  callSession,
  isolatedEnv,
  journalEntries,
  makeFakeHost,
  tmpDir,
  type FakeHost,
} from "../support/helpers.ts"
import {
  TRANSITION_ENTRY_TYPES,
  createPostureState,
  wrapJournalerForPosture,
} from "../../src/hooks/posture.ts"

/** Boots the plugin over a fake host with a temp metrics dir. */
async function boot(
  config: Record<string, any> = {},
): Promise<{ h: FakeHost; dispose: () => void; metricsDir: string }> {
  const metricsDir = tmpDir()
  const h = makeFakeHost()
  const setup = turnstile(h.host, {
    env: isolatedEnv(metricsDir),
    config: { home: metricsDir, alwaysEnforce: true, ...config },
  })
  const dispose = (await setup(h.host)) as () => void
  return { h, dispose, metricsDir }
}

/** A minimal usable parent context draft. */
function draft(overrides: Record<string, any> = {}): Record<string, any> {
  return { sessionID: "p1", system: [{ type: "text", text: "base" }], ...overrides }
}

/** The joined model-visible text of a context draft's system array. */
function systemText(d: Record<string, any>): string {
  return d.system.map((b: { text?: unknown }) => String(b?.text ?? "")).join("\n")
}

/** A recording in-memory journaler backing the wrapper unit tests. */
function fakeJournaler(): Journaler & { entries: Array<Record<string, unknown>> } {
  const entries: Array<Record<string, unknown>> = []
  return {
    entries,
    journalPath: "/metrics/turnstile.jsonl",
    sessionsDir: "/metrics/sessions",
    tracePath: "/metrics/gate-events.log",
    journalPathFor: (parentID) => `/metrics/sessions/${parentID}.jsonl`,
    journal: (entry) => {
      entries.push(entry)
    },
    traceEvent: () => {},
    bindAnchorSinks: () => {},
    anchor: () => {},
    anchorAsync: async () => {},
  }
}

test("TRANSITION_ENTRY_TYPES covers the journaled state-transition types", () => {
  for (const t of [
    "gate",
    "verdict",
    "plan",
    "plan-review",
    "suspended",
    "engagement",
    "blocked",
    "task-complete",
  ])
    assert.ok(TRANSITION_ENTRY_TYPES.has(t), `missing transition type ${t}`)
  assert.ok(!TRANSITION_ENTRY_TYPES.has("error"))
  assert.ok(!TRANSITION_ENTRY_TYPES.has("policy"))
})

test("the wrapper arms on a transition entry and delegates the rest of the journaler", async () => {
  const original = fakeJournaler()
  const posture = createPostureState()
  const wrapped = wrapJournalerForPosture(original, (sid) =>
    posture.arm((id) => (id === "c1" ? "p1" : (id ?? "")), sid),
  )
  wrapped.journal({ type: "gate", sessionID: "c1" })
  assert.ok(posture.pending.has("p1"), "transition armed the parent")
  assert.deepEqual(original.entries, [{ type: "gate", sessionID: "c1" }])
  // Delegation: every non-journal member reaches the original journaler.
  assert.equal(wrapped.journalPath, original.journalPath)
  assert.equal(wrapped.sessionsDir, original.sessionsDir)
  assert.equal(wrapped.tracePath, original.tracePath)
  assert.equal(wrapped.journalPathFor("p1"), original.journalPathFor("p1"))
  wrapped.traceEvent("orchestrator", "dispatch", "d")
  wrapped.bindAnchorSinks([])
  wrapped.anchor("task-complete")
  await Promise.resolve(wrapped.anchorAsync("session-end"))
})

test("the wrapper ignores non-transition types and entries without a string session id", () => {
  const posture = createPostureState()
  const wrapped = wrapJournalerForPosture(fakeJournaler(), (sid) =>
    posture.arm((id) => id ?? "", sid),
  )
  wrapped.journal({ type: "error", sessionID: "p1" })
  wrapped.journal({ type: "gate" })
  wrapped.journal({ type: "gate", sessionID: 42 })
  assert.equal(posture.pending.size, 0)
})

test("a throwing arm is swallowed and journaled via the original journaler", () => {
  const original = fakeJournaler()
  const wrapped = wrapJournalerForPosture(original, () => {
    throw new Error("boom")
  })
  wrapped.journal({ type: "verdict", sessionID: "p1" })
  assert.equal(original.entries.length, 2)
  assert.equal(original.entries[0]!.type, "verdict")
  assert.equal(original.entries[1]!.type, "error")
  assert.match(String(original.entries[1]!.error), /^posture arm: .*boom/)
})

test("posture state: arm no-ops on an unresolved parent; consume is one-shot", () => {
  const posture = createPostureState()
  posture.arm(() => "", "p1")
  assert.equal(posture.pending.size, 0)
  posture.arm(() => "p1", "p1")
  assert.ok(posture.consume("p1"))
  assert.ok(!posture.consume("p1"))
})

test("a journaled transition arms a one-shot posture line on the next context fire", async () => {
  const { h, dispose, metricsDir } = await boot()
  try {
    // No transition yet: the context fire carries no posture line.
    const before = draft()
    await callSession(h, "context", before)
    assert.ok(!systemText(before).includes("turnstile posture:"))
    // A work prompt engages the session: the journaled engagement transition
    // arms the posture for the parent.
    await callSession(h, "prompt", { sessionID: "p1", text: "run the pipeline on the login bug" })
    const armed = draft()
    await callSession(h, "context", armed)
    const text = systemText(armed)
    assert.match(text, /turnstile posture: armed /)
    assert.match(text, /plan=PENDING\(need plan-reviewer APPROVE\)/)
    assert.ok(
      journalEntries(metricsDir).some((l) => l.type === "engagement"),
      "engagement transition journaled",
    )
    // One-shot: the next fire carries no posture line.
    const after = draft()
    await callSession(h, "context", after)
    assert.ok(!systemText(after).includes("turnstile posture:"))
  } finally {
    dispose()
  }
})

test("a resume marker arms a dormant posture line for a disengaged session", async () => {
  const { h, dispose } = await boot({ alwaysEnforce: false })
  try {
    // The resume literal journals a `suspended` transition (action on)
    // without engaging the session; the cleared bucket renders the
    // fresh-bucket posture rather than minting.
    await callSession(h, "prompt", { sessionID: "p1", text: "TURNSTILE ON: resume" })
    const d = draft()
    await callSession(h, "context", d)
    assert.match(systemText(d), /^base/)
    assert.match(systemText(d), /turnstile posture: dormant plan=PENDING/)
  } finally {
    dispose()
  }
})

test("a suspend marker arms a suspended posture line", async () => {
  const { h, dispose } = await boot()
  try {
    await callSession(h, "prompt", { sessionID: "p1", text: "TURNSTILE OFF: pause" })
    const d = draft()
    await callSession(h, "context", d)
    assert.match(systemText(d), /turnstile posture: suspended /)
  } finally {
    dispose()
  }
})

test("the skip matrix precedes the posture append, leaving the arm pending", async () => {
  const { h, dispose } = await boot()
  try {
    await callSession(h, "prompt", { sessionID: "p1", text: "run the pipeline on the login bug" })
    // A pipeline agent's own primary turn skips injection entirely; the
    // pending posture is not consumed.
    const agentDraft = draft({ agent: "planner" })
    await callSession(h, "context", agentDraft)
    assert.ok(!systemText(agentDraft).includes("turnstile posture:"))
    // The parent's next turn still carries the armed posture.
    const parentDraft = draft()
    await callSession(h, "context", parentDraft)
    assert.match(systemText(parentDraft), /turnstile posture: armed /)
  } finally {
    dispose()
  }
})

test("a throwing suspension read degrades to not suspended and still renders", async () => {
  // Driven through the exported concern factory with a hostile ledger: the
  // suspension read throws, the mode degrades to not suspended, and the
  // fresh-bucket dormant posture still lands (no mint).
  const { createContextSurface } = await import("../../src/hooks/context-surface.ts")
  const posture = createPostureState()
  posture.arm(() => "p1", "p1")
  const entries: Array<Record<string, unknown>> = []
  const st = {
    journaler: {
      journalPath: "",
      sessionsDir: "",
      tracePath: "",
      journalPathFor: () => "",
      journal: (e: Record<string, unknown>) => {
        entries.push(e)
      },
      traceEvent: () => {},
      bindAnchorSinks: () => {},
      anchor: () => {},
      anchorAsync: async () => {},
    } as Journaler,
    ledger: {
      childToParent: new Map<string, string>(),
      isSuspended: (): boolean => {
        throw new Error("suspension read down")
      },
      peek: (): undefined => undefined,
    },
    subagentNames: new Set<string>(),
    policyText: "P",
    configWarnings: [],
    flags: {
      configWarningsPending: false,
      observeSummaryPending: false,
      draftDiagnosticDone: true,
      draftShapeErrorJournaled: true,
    },
    intentNudgePending: new Map<string, string>(),
    posture,
    journalPolicy: (): void => {},
    enforcementArmed: (): boolean => false,
  }
  const surface = createContextSurface(st as any)
  const d = draft()
  surface.injectContextPolicy(d as any)
  assert.match(systemText(d), /turnstile posture: dormant plan=PENDING/)
  assert.equal(entries.length, 0)
})

test("a throwing posture append journals and never throws", async () => {
  const { h, dispose, metricsDir } = await boot()
  try {
    await callSession(h, "prompt", { sessionID: "p1", text: "run the pipeline on the login bug" })
    const frozen = draft({
      system: Object.freeze([{ type: "text", text: "base" }]) as unknown as any[],
    })
    await callSession(h, "context", frozen)
    assert.ok(
      journalEntries(metricsDir).some(
        (l) => l.type === "error" && String(l.error).startsWith("posture:"),
      ),
      "posture append failure journaled",
    )
  } finally {
    dispose()
  }
})
