/**
 * @fileoverview Gate-marker parsing boundary: the GATE/VERDICT marker arms
 * extracted from `parseGateMarkers` in `src/markers/markers.ts`. Pure with respect to
 * journal and filesystem; the caller journals the returned marker events.
 * The marker regex literals stay canonical in `src/markers/markers.ts`; this module
 * receives the compiled regexes as parameters.
 */

import type {
  GateEvidenceMode,
  GateState,
  MarkerEvent,
  TestOverlapEvidence,
} from "../util/types.ts"
import { GATE_RE, QUESTION_RE, VERDICT_RE, gateResultOf, normalizeMarker } from "./markers.ts"

/**
 * Records first-sight provenance for a dedup key and accounts for a
 * cross-child suppression. Returns false when the key was already seen (the
 * marker is a dedup hit), true on first sight. On a dedup hit whose raw
 * session differs from the stored provenance, the pending cross-child
 * suppression counter is incremented, but only for gate-kind keys (see the
 * provenance note on parseGateMarkers); re-delivery by the same raw session
 * stays silent.
 * @param state Mutable gate state for the parent session.
 * @param key The dedup key (scope + marker identity).
 * @param raw Raw session ID that produced the marker.
 * @param gate True when the key gates a gate-kind marker (a `GATE:` match),
 *     false for a verdict-kind marker (a `VERDICT:` match).
 * @returns True on first sight (the caller should record it); false on a dedup hit.
 */
function observeMarker(state: GateState, key: string, raw: string, gate: boolean): boolean {
  if (state.seen.has(key)) {
    // Cross-child suppression is charged to `suppressedPending` only for
    // gate-kind hits: a verdict-kind dedup hit is suppressed
    // here and owned by the marker-gated store-diff layer, so it must not bleed
    // into the next emitted event's `suppressed` field (which, for a gate
    // event, is the gate-event `suppressed` reported in the journal).
    if (gate && raw && state.seenFrom.get(key) !== raw) state.suppressedPending += 1
    return false
  }
  state.seen.add(key)
  state.seenFrom.set(key, raw)
  return true
}

/**
 * Reads and zeroes the pending cross-child suppression counter. Returns the
 * count accumulated since the last emitted event (0 on a fresh bucket).
 * @param state Mutable gate state for the parent session.
 * @returns The pending suppression count, leaving `suppressedPending` at 0.
 */
function takePending(state: GateState): number {
  const pending = state.suppressedPending
  state.suppressedPending = 0
  return pending
}

/**
 * Applies a first-sight PASS gate marker: under `passVerified === false`
 * (enforce-only) the claim is flagged without flipping; otherwise the gate
 * greens and any stale unverified claim clears. The verified/mode stamp is
 * applied only when the caller supplied one (the `"off"` mode leaves both
 * undefined for byte-identical legacy output).
 * @param state Mutable gate state for the parent session.
 * @param gate The matched gate marker text.
 * @param gateCount Number of gate matches in the text (earlier ones are the
 *     suppressed count).
 * @param passVerified PASS flip switch: false flags without flipping;
 *     undefined or true flips.
 * @param stampVerified Journal stamp for the PASS event, or undefined when
 *     the event must stay byte-identical to legacy output.
 * @param stampMode Evidence mode at stamp time.
 * @param overlap Test-overlap evidence for the PASS, or undefined when not
 *     computed (absent ⇒ the event stays byte-identical to legacy output).
 * @param events The event list to append the emitted event to.
 */
function applyGatePass(
  state: GateState,
  gate: string,
  gateCount: number,
  passVerified: boolean | undefined,
  stampVerified: boolean | undefined,
  stampMode: GateEvidenceMode | undefined,
  overlap: TestOverlapEvidence | undefined,
  events: MarkerEvent[],
): void {
  // passVerified === false (enforce-only) flags the last unverified
  // claim without flipping; undefined (flag/off) or true flips as before.
  if (passVerified === false) {
    state.unverifiedPass = gate
  } else {
    state.hasGatePass = true
    state.unverifiedPass = ""
  }
  // Stamp verified/mode only when the caller supplied a stamp: the
  // `"off"` mode leaves both undefined for byte-identical legacy output.
  const stamp = stampVerified !== undefined ? { verified: stampVerified, mode: stampMode } : {}
  const overlapStamp = overlap !== undefined ? { overlap } : {}
  events.push({
    kind: "gate",
    marker: gate,
    result: "PASS",
    suppressed: gateCount - 1 + takePending(state),
    ...stamp,
    ...overlapStamp,
  })
}

/**
 * Applies a first-sight gate marker after the dedup and authority checks,
 * dispatching on the marker's result. A re-run's FAIL un-greens a gate set by
 * an earlier PASS, even across different texts: the latest observed result
 * wins (and clears any unverified PASS left by an earlier enforce-only
 * rejection).
 * @param state Mutable gate state for the parent session.
 * @param gate The matched gate marker text.
 * @param gateRe The gate marker regex that produced the marker.
 * @param gateCount Number of gate matches in the text.
 * @param passVerified PASS flip switch (see `applyGatePass`).
 * @param stampVerified Journal stamp for the PASS event, or undefined.
 * @param stampMode Evidence mode at stamp time.
 * @param overlap Test-overlap evidence for the PASS, or undefined.
 * @param events The event list to append the emitted event to.
 */
function applyGateResult(
  state: GateState,
  gate: string,
  gateRe: RegExp,
  gateCount: number,
  passVerified: boolean | undefined,
  stampVerified: boolean | undefined,
  stampMode: GateEvidenceMode | undefined,
  overlap: TestOverlapEvidence | undefined,
  events: MarkerEvent[],
): void {
  const result: "PASS" | "FAIL" = gateResultOf(gate, gateRe)
  if (result === "PASS") {
    applyGatePass(state, gate, gateCount, passVerified, stampVerified, stampMode, overlap, events)
    return
  }
  state.hasGatePass = false
  state.unverifiedPass = ""
  events.push({
    kind: "gate",
    marker: gate,
    result,
    suppressed: gateCount - 1 + takePending(state),
  })
}

/**
 * Applies the last gate marker in a text: dedup first, then the authority
 * predicate (a denied kind is applied nowhere and stamps nothing;
 * `observeMarker` has already registered the dedup key, so re-delivery of the
 * same text stays silent and the marker alone is emitted first-sight for
 * audit), then the result arm.
 * @param state Mutable gate state for the parent session.
 * @param gate The matched gate marker text.
 * @param gateRe The gate marker regex that produced the marker.
 * @param gateCount Number of gate matches in the text.
 * @param dedupScope Key prefix partitioning the dedup set.
 * @param raw Raw session ID that produced the marker.
 * @param passVerified PASS flip switch (see `applyGatePass`).
 * @param stampVerified Journal stamp for the PASS event, or undefined.
 * @param stampMode Evidence mode at stamp time.
 * @param kindAllowed Optional predicate deciding whether a kind is
 *     authoritative for the emitting session.
 * @param overlap Test-overlap evidence for the PASS, or undefined.
 * @param events The event list to append the emitted event to.
 */
function applyGateMarker(
  state: GateState,
  gate: string,
  gateRe: RegExp,
  gateCount: number,
  dedupScope: string,
  raw: string,
  passVerified: boolean | undefined,
  stampVerified: boolean | undefined,
  stampMode: GateEvidenceMode | undefined,
  kindAllowed: ((kind: "gate" | "verdict") => boolean) | undefined,
  overlap: TestOverlapEvidence | undefined,
  events: MarkerEvent[],
): void {
  const key = `${dedupScope}gate\u0000${gate}`
  if (!observeMarker(state, key, raw, true)) return
  if (kindAllowed && !kindAllowed("gate")) {
    events.push({ kind: "gate", marker: gate, authority: "suppressed" })
    return
  }
  applyGateResult(
    state,
    gate,
    gateRe,
    gateCount,
    passVerified,
    stampVerified,
    stampMode,
    overlap,
    events,
  )
}

/**
 * Applies the last verdict marker in a text: dedup first, then the authority
 * predicate (a denied kind is applied nowhere (not even the verdict store)
 * and stamps nothing; marker-only first-sight event for the caller to
 * journal). `rounds` reflects the dispatch-based reviewer round count;
 * verdicts no longer increment it (cap is enforced per dispatch in gates.ts).
 * @param state Mutable gate state for the parent session.
 * @param verdict The matched verdict marker text.
 * @param verdictCount Number of verdict matches in the text.
 * @param dedupScope Key prefix partitioning the dedup set.
 * @param raw Raw session ID that produced the marker.
 * @param kindAllowed Optional predicate deciding whether a kind is
 *     authoritative for the emitting session.
 * @param events The event list to append the emitted event to.
 */
function applyVerdictMarker(
  state: GateState,
  verdict: string,
  verdictCount: number,
  dedupScope: string,
  raw: string,
  kindAllowed: ((kind: "gate" | "verdict") => boolean) | undefined,
  events: MarkerEvent[],
): void {
  const key = `${dedupScope}verdict\u0000${verdict}`
  if (!observeMarker(state, key, raw, false)) return
  if (kindAllowed && !kindAllowed("verdict")) {
    events.push({ kind: "verdict", marker: verdict, authority: "suppressed" })
    return
  }
  events.push({
    kind: "verdict",
    marker: verdict,
    rounds: state.reviewRounds,
    suppressed: verdictCount - 1 + takePending(state),
  })
}

/**
 * Parses GATE and VERDICT markers out of assistant text, mutating the given
 * gate state (dedup set, gate-pass flag, first-sight provenance) and returning
 * only first-sight observations for the caller to journal. The reviewer round
 * cap is counted per dispatch in `gates.ts`, not here.
 *
 * Only the last GATE/VERDICT match per text is observed (latest-wins);
 * earlier matches in the same text are reported via `suppressed` so the
 * caller can journal their loss. Latest-wins also applies across texts:
 * an observed `GATE: FAIL` clears a previously recorded `GATE: PASS`.
 *
 * Streaming sources (`message.part.updated`, text deltas) re-deliver the
 * same accumulated text; dedup on marker identity ensures the journal only
 * ever sees first sight. `dedupScope` partitions the dedup set: task-result
 * deliveries pass a unique scope per delivery so a re-run emitting a
 * byte-identical marker is still journaled, while streaming sources share
 * the empty scope.
 *
 * Provenance note: the bucket `seen`/`seenFrom`/`suppressedPending` set now
 * tracks gate-kind first-sight and cross-child suppression (the pending
 * counter charges only gate-kind hits, so verdict-kind cross-child hits never
 * surface as a gate-event suppression). Streaming VERDICT dedup keys on
 * `(scope, marker)`, so identical re-delivery and a cross-source same-marker
 * replay are both suppressed here, and only a marker flip is emitted for the
 * setup layer to journal; the store records source changes for attribution,
 * while the journal sees only marker flips.
 *
 * @param state Mutable gate state for the parent session.
 * @param text The assistant text to scan.
 * @param gateRe The gate marker regex (defaults to the canonical GATE_RE).
 * @param verdictRe The verdict marker regex (defaults to VERDICT_RE).
 * @param dedupScope Key prefix partitioning the dedup set (default "").
 * @param raw Raw session ID that produced the marker (child provenance).
 * @param passVerified PASS flip switch: false (enforce-only) flags the last
 *     unverified claim without flipping; undefined (flag/off) or true flips.
 * @param stampVerified Journal stamp for the PASS event, or undefined when the
 *     event must stay byte-identical to legacy output (the `"off"` mode).
 * @param stampMode Evidence mode at stamp time (replay uses it to distinguish
 *     enforce non-flipping entries from flag flipping ones).
 * @param kindAllowed Optional predicate deciding whether a kind is
 *     authoritative for the emitting session. Absent ⇒ every kind is allowed
 *     (all existing callers are byte-identical); when present, a denied kind
 *     is applied nowhere and emitted first-sight with `authority:"suppressed"`
 *     for the caller to journal and drop (dedup is still registered, so the
 *     same text re-delivered stays silent).
 * @param overlap Optional test-overlap evidence stamped on the PASS event
 *     when computed (absent ⇒ events stay byte-identical to legacy output).
 * @returns Marker events observed for the first time in this text.
 */
export function parseGateMarkers(
  state: GateState,
  text: string,
  gateRe: RegExp = GATE_RE,
  verdictRe: RegExp = VERDICT_RE,
  dedupScope = "",
  raw = "",
  passVerified?: boolean,
  stampVerified?: boolean,
  stampMode?: GateEvidenceMode,
  kindAllowed?: (kind: "gate" | "verdict") => boolean,
  overlap?: TestOverlapEvidence,
): MarkerEvent[] {
  const events: MarkerEvent[] = []
  if (!text) return events
  const gate = lastMarkerMatches(text, gateRe)
  const verdict = lastMarkerMatches(text, verdictRe)
  applyLastMarkers(
    state,
    gate,
    gateRe,
    verdict,
    dedupScope,
    raw,
    passVerified,
    stampVerified,
    stampMode,
    kindAllowed,
    overlap,
    events,
  )
  return events
}

/**
 * Finds the last match of a marker regex in a text and counts its
 * occurrences: the pair fed to the per-kind apply helpers (the last
 * observation wins; the count feeds the dedup/journal stamps).
 * @param text The text scanned for markers.
 * @param re The marker regex.
 * @returns The last match without its leading decoration (canonical, see
 *     `normalizeMarker`; null when the text carries none) and the total raw
 *     match count.
 */
function lastMarkerMatches(text: string, re: RegExp): { match: string | null; count: number } {
  const matches = text.match(re) ?? []
  const last = matches[matches.length - 1] ?? null
  return { match: last === null ? null : normalizeMarker(last), count: matches.length }
}

/**
 * Applies the last-observed gate and verdict markers (when present) to the
 * state and collects their first-sight events for the caller.
 * @param state The gate state the markers mutate.
 * @param gate The last gate marker match + count.
 * @param gateRe The gate marker regex that produced the gate match.
 * @param verdict The last verdict marker match + count.
 * @param dedupScope Dedup scope shared by both kinds.
 * @param raw The raw child session ID (provenance).
 * @param passVerified PASS flip switch: false (enforce-only) flags the last
 *     unverified claim without flipping; undefined (flag/off) or true flips.
 * @param stampVerified Journal stamp for the PASS event, or undefined when the
 *     event must stay byte-identical to legacy output (the `"off"` mode).
 * @param stampMode Evidence mode at stamp time.
 * @param kindAllowed Optional kind-authority predicate.
 * @param overlap Optional test-overlap evidence stamped on the PASS event.
 * @param events The accumulator the first-sight events are pushed to.
 */
function applyLastMarkers(
  state: GateState,
  gate: { match: string | null; count: number },
  gateRe: RegExp,
  verdict: { match: string | null; count: number },
  dedupScope: string,
  raw: string,
  passVerified: boolean | undefined,
  stampVerified: boolean | undefined,
  stampMode: GateEvidenceMode | undefined,
  kindAllowed: ((kind: "gate" | "verdict") => boolean) | undefined,
  overlap: TestOverlapEvidence | undefined,
  events: MarkerEvent[],
): void {
  if (gate.match) {
    applyGateMarker(
      state,
      gate.match,
      gateRe,
      gate.count,
      dedupScope,
      raw,
      passVerified,
      stampVerified,
      stampMode,
      kindAllowed,
      overlap,
      events,
    )
  }
  if (verdict.match) {
    applyVerdictMarker(state, verdict.match, verdict.count, dedupScope, raw, kindAllowed, events)
  }
}

/**
 * Strips marker lines that echo untrusted text (a plan file's content) from
 * an authoritative emitter's output before the live parse: a line is dropped
 * only when it matches a marker regex, appears verbatim (trimmed) in the
 * untrusted text, and carries plan context: an adjacent output line is also a
 * non-blank plan line (a blank line carries no plan context, so a verdict
 * separated from plan text by blank lines is the emitter's own output). A
 * marker-shaped line quoted standalone is treated as the
 * emitter's own output, so a genuine verdict identical to a plan-quoted
 * canonical example survives; an echoed marker line cannot flip the gate, and
 * an echo after a genuine BLOCK can no longer win latest-wins (the parse
 * reads the sanitized text). Mirrors the `priorOutputTail` stripping
 * precedent. Pure; the shared /g regexes are cloned non-globally so
 * `lastIndex` never advances.
 * @param text The emitter text to sanitize.
 * @param untrusted The untrusted text (the round's concatenated plan
 *     contents); empty means nothing to strip.
 * @param gateRe The compiled GATE marker regex.
 * @param verdictRe The compiled VERDICT marker regex.
 * @returns The sanitized text (unchanged when `untrusted` is empty).
 */
export function stripEchoedMarkerLines(
  text: string,
  untrusted: string,
  gateRe: RegExp,
  verdictRe: RegExp,
): string {
  if (untrusted === "") return text
  const untrustedLines = new Set(untrusted.split("\n").map((line) => line.trim()))
  const gate = new RegExp(gateRe.source, gateRe.flags.replace("g", ""))
  const verdict = new RegExp(verdictRe.source, verdictRe.flags.replace("g", ""))
  const lines = text.split("\n")
  const isPlanLine = lines.map((line) => line.trim() !== "" && untrustedLines.has(line.trim()))
  const isMarker = lines.map((line) => gate.test(line) || verdict.test(line))
  return lines
    .filter(
      (_line, i) =>
        !isMarker[i] ||
        !isPlanLine[i] ||
        (isPlanLine[i - 1] !== true && isPlanLine[i + 1] !== true),
    )
    .join("\n")
}

/**
 * One first-sight `QUESTION:` observation: the full matched marker text, the
 * question text (everything after `QUESTION: `), and the authority verdict
 * (`"ok"` when the emitting session may open a question, `"suppressed"`
 * otherwise (an audit-only observation that pauses nothing).
 */
export interface QuestionEvent {
  marker: string
  question: string
  authority: "ok" | "suppressed"
}

/**
 * Extracts the question text from one matched marker span: everything after
 * the `QUESTION: ` token (the leading markdown decoration the regex tolerates
 * precedes the token, so the token index, not a fixed offset, is the split
 * point).
 * @param marker The full matched marker text.
 * @returns The question text ("" when the token is somehow absent).
 */
function questionTextOf(marker: string): string {
  const at = marker.indexOf("QUESTION: ")
  return at === -1 ? "" : marker.slice(at + "QUESTION: ".length)
}

/**
 * Parses the last `QUESTION:` marker out of assistant text, mutating the
 * given gate state's dedup set and returning the first-sight observation for
 * the caller to journal (null when the text carries no question or the marker
 * was already seen). Deliberately separate from `parseGateMarkers`: that
 * function's signature and callers are byte-identity-sensitive, and a
 * question carries no counted fields, so a dedicated arm keeps the
 * GATE/VERDICT path untouched.
 *
 * Dedup keys on `(scope, question text)` through the same provenance
 * machinery as the other kinds (`gate = false`, so a cross-child re-delivery
 * never charges the gate suppression counter). Authority is threaded in as a
 * resolved boolean (the caller resolves the emitting agent against the
 * configured executor stage): a denied observation is returned with
 * `authority:"suppressed"` for audit journaling and pauses nothing, but the
 * dedup key is still registered so the same text re-delivered stays silent.
 * @param state Mutable gate state for the parent session.
 * @param text The assistant text to scan.
 * @param questionRe The question marker regex (defaults to QUESTION_RE).
 * @param dedupScope Key prefix partitioning the dedup set (default "").
 * @param raw Raw session ID that produced the marker (child provenance).
 * @param allowed Whether the emitting session may open a question (default
 *     true).
 * @returns The first-sight question observation, or null when none.
 */
export function parseQuestionMarker(
  state: GateState,
  text: string,
  questionRe: RegExp = QUESTION_RE,
  dedupScope = "",
  raw = "",
  allowed = true,
): QuestionEvent | null {
  if (!text) return null
  const matches = text.match(questionRe) ?? []
  const marker = matches[matches.length - 1]
  if (!marker) return null
  const question = questionTextOf(marker)
  const key = `${dedupScope}question\u0000${question}`
  if (!observeMarker(state, key, raw, false)) return null
  return { marker, question, authority: allowed ? "ok" : "suppressed" }
}
