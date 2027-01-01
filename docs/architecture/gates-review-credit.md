# Reviewer credit and ensemble

[← docs/architecture/gates.md](gates.md)

How a reviewer verdict becomes landing credit: the ensemble count, the
diversity check, the grounding correlation, and the suppression of
marker echoes from plan text.

## Reviewer ensemble and diversity

`reviewEnsembleComplete` withholds landing credit while fewer than
`reviewEnsembleSize` (default 2) unwaived reviewer dispatches are
counted. A reviewer dispatch admitted on
the dormant arm (a session disengaged by `continuation-drop`) also
increments the ensemble counter and journals the count entry via
`countReviewerEnsemble`, so the credit check stays symmetric with
dispatch-time admission; the dormant arm neither consumes nor is bounded
by the round cap. A counted APPROVE must also be grounded in a journaled
`GATE: PASS` or an evidence-tracker hit (see
[reviewer credit grounding](#reviewer-credit-grounding)).

Under `reviewEnsembleDiversity:"agent"`/`"model"` (enforce mode only) the
counted dispatches must additionally carry distinct reviewer agents /
model IDs, observed at reviewer result delivery into
`reviewerEnsembleIdentities` (one slot per counted dispatch, filled
verdict-agnostically: a BLOCK delivery fills its slot too; waived
dispatches never claim one). The eligible reviewer names are the
configured `agents.reviewerSet` (default: the configured `agents.reviewer`
name plus the shipped second reviewer `reviewer2`), so dispatches to any
set member count and capture their own identity. An identity list shorter
than the dispatch count, or a duplicate identity on the chosen axis,
refuses the credit (fail-closed: an unobserved identity cannot prove
diversity).

A reviewer dispatch admitted against an already-retired task
(`taskComplete`, e.g. same-turn after a `TASK DONE:` marker) first re-arms
the ensemble metering (`reviewerDispatches`, `reviewerEnsembleIdentities`,
`reviewRounds`, `reviewWaiverRounds` reset to fresh via
`resetRetiredTaskEnsemble`, before the round-cap enforcement and the
count), so the post-retire ensemble starts and can complete independently
of the retired task's count. A retired bucket with no post-retire
dispatch keeps its count for the interrupted-review recovery carry
([gates-lifecycle](gates-lifecycle.md#interrupted-review-recovery)).

Escapes: `reviewEnsemble:"advise"`; `reviewEnsembleDiversity:"off"` (the
default) skips the identity check entirely; at load, `maxReviewerRounds <
reviewEnsembleSize` under `reviewEnsemble:"enforce"` is clamped to
`reviewEnsembleSize` with a warning naming the original value (the clamp
pattern of `readBudgetWarning`), so the ensemble is always satisfiable.

## Reviewer credit grounding

A counted reviewer `VERDICT: APPROVE` must correlate with the task's
journaled verification facts. At `creditReviewApproval`
(`src/hooks/hooks-core.ts`) every reviewer APPROVE is run through
`correlateReviewCredit` (`src/hooks/review-credit.ts`): the verdict counts as
credit only when a prior journaled `GATE: PASS` for the parent in the task
window (`hasGatePass`) or a live evidence-tracker hit grounds it. Dispatch
records and touched change-set paths are journaled as informational hits but
never ground alone, so a waiver-opened reviewer dispatch cannot self-ground.

An ungrounded verdict is uncounted (`hasReviewApprove` stays false), journals
a `review-credit` row with `decision:"uncounted"` plus a refusal-stamped
ensemble entry (`refusedApprove:true`, the same replay suppression the
ensemble-incomplete refusal uses), and fires one bounded citation-only
re-prompt (`retryReviewerGrounding`): the reviewer is asked to restate the
marker and cite the verified gate pass or test run it rests on, never to
re-review. The re-prompt shares the compliance retry's per-child
`agentMarkerRetry` budget and journals the same `marker-retry` row shape.
When a later grounded credit lands, a clearing ensemble entry
(`refusedApprove:false`) is journaled so replay's last-wins suppression does
not bury it.

`gateEvidence:"off"` skips the correlation entirely (credit
behaves as before the grounding check). Correlation errors fail open: an
`error` row is journaled and the verdict credits. Every correlation outcome
is journaled as a `review-credit` row ([persistence](persistence.md)), so the
approval's provenance stays inspectable. `guardReviewerDispatch` still blocks
the reviewer dispatch itself until `hasGatePass`; the grounding check closes
the remaining holes (waiver-opened dispatches, gate resets, out-of-band
deliveries).

## Plan-echo suppression

Marker lines that also appear in the plan file content are treated as echoes
of untrusted text: before the live parse of plan-reviewer output, a GATE or
VERDICT line is removed only when its text matches a line of the round's plan
files and an adjacent output line is also a non-blank plan line (an echo
carries the plan's context; a blank line carries no plan context, so a
verdict separated from plan text by blank lines is the emitter's own output,
and a genuine verdict stands alone). A verdict identical to a
plan-quoted canonical example therefore survives.
An unreadable plan suppresses nothing (fail open). The round's plan files are
the names the latest plan-reviewer dispatch prompt mentioned
(`planReviewTarget`); the reader (`Gates.planEchoText`,
`src/gates/plan-gate-status.ts`) concatenates their contents with a bounded
mtime-keyed cache, skips missing or oversized (over 1 MiB) files, and journals
non-ENOENT read errors. Only the plan-reviewer emitter is sanitized: it is the
one verdict-authoritative emitter fed plan content as untrusted input.

On Claude Code the echo text is not stored: the review gate re-derives it at
review time from the replayed dispatch row's resolved plan row name (the row
name the dispatch's admission-time echo decision resolved the round's plan
under, persisted on the row; the prompt's name candidates are the fallback
when the dispatch resolved none) through the shared plan-store scan reader,
and applies it only when the attributed leg's agent is the plan reviewer. A
code reviewer quoting the plan keeps its genuine verdict.
