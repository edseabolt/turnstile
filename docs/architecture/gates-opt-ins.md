# Opt-in pipeline gates

[← docs/architecture/gates.md](gates.md)

The opt-in extensions that pause the pipeline for a human or corroborate
its evidence: user plan review, the executor question pause, the
requirements phase, and test-overlap corroboration.

## User plan review (opt-in pause)

With `planUserReview: true` (default `false`, the fully-automated flow), the
pipeline pauses between the planner writing a plan and the plan-reviewer
dispatch: an admitted planner dispatch arms `planReviewPending` (journaled as
a `plan-review` `pause` row), and the next plan-reviewer dispatch is blocked
with a deliberate `BLOCKED by turnstile:` error naming the pending plan and
the two literals.

The user accepts or rejects via their OWN prompt:
`planReviewAcceptMarker` (default `PLAN REVIEWED:`) clears the pause so
the reviewer dispatch proceeds (the reviewer reads the plan text from the
plan store; the accept does not change it), and
`planReviewRejectMarker` (default `PLAN REJECTED:`) retires the task scope
with no counted plan-reviewer dispatch (a new planner dispatch re-arms the
pause).

The flag is restart-sticky: it rides `carryStickyFlags` across
task-scope resets and is restored by the last-wins `plan-review` replay fold,
so the pause survives both a restart and the user-prompt boundary. The
literals are admission-only (never agent-dispatchable) and waivers do not
bypass the pause; a prompt carrying neither literal leaves the pause armed
(fail-toward-strict: a lost accept never dispatches an unreviewed plan).

Because the pause survives a task-scope reset while the planner dispatch
anchor does not, the plan-reviewer dispatch runs a recovery-gap
admission-time echo (`ingestPlanEcho`) when that anchor is absent: the
dispatch prompt's fenced `## Decomposition` block records as a draft row
before the deliberate block fires, so the documented manual recovery path
works even though the presence gate's own echo skipped on the missing
anchor. The write is the same unconditional echo the gate runs for an
anchored session: a prompt naming an existing row supersedes it in place,
stale or fresh. The
recorded plan is also
mirrored to the repo-local plans directory (`.opencode/plans/`, the
`PLANS_DIR` constant in `src/gates/plans-store.ts`, resolved against the
session's project dir via `plansDirFor`): every successful
`recordDraftPlan` writes `<plansDir>/<row-name>.md` (`mirrorPlanFile`), and
a failed mirror journals a `plan-mirror` drop row and persists a
`planner-drop` row, so the failure surfaces to the parent instead of
staying silent.

## Executor question pause

When the executor's task result carries a first-sight `QUESTION: <text>`
marker (parsed by `parseQuestionMarker`; only the configured executor stage's
deliveries carry question authority: a question from any other emitter is
journaled `authority:"suppressed"` and pauses nothing), the parent's bucket
arms `questionPending`/`questionOpenedAt` and journals a `question` `open`
row. The next pipeline dispatch is blocked with a deliberate
`BLOCKED by turnstile:` error naming the question (journaled
`reason:"question-pending"`); the dispatch after that block is the
user-relayed answer: both fields clear, an `answer` row journals, and the
dispatch proceeds with its prompt verbatim.

The user can cancel instead:
`questionCancelMarker` (default `QUESTION CANCELLED:`) in their own prompt
clears the pause and journals a `cancel` row. A pending question aged past
`questionTimeoutMinutes` (default `0`: never) resolves per
`questionTimeoutAction`: `hold` (default) keeps blocking; `resume` clears the
pause, journals a `timeout` row, and lets the dispatch proceed with a warning
line appended to the dispatch prompt.

The pause is task-scoped and
restart-sticky: it rides `carryStickyFlags`/`mergeAfterReplay` and the
continuation-carry predicate, and is restored by the last-wins `question`
replay fold (the open row's `ts` re-arms the timeout clock, so a restart does
not reset it).

## Requirements phase (opt-in, ungated)

With `requirementsPhase: true` (default `false`; the pipeline is
byte-identical when off), non-trivial tasks dispatch a `requirements` subagent
before the planner: it converts the user's request into a spec (objective,
explicit/implied requirements, constraints, non-goals, numbered acceptance
criteria `AC-1…AC-n`, and Open Questions each marked blocking or
non-blocking). The orchestrator relays any remaining Open Questions to the
user, folds the written answers in (an explicit delegation is recorded with
its scope), and passes the finalized spec verbatim into the planner dispatch
prompt.

If the task needs the spec on disk, the dispatch prompt names a path
under `.opencode/requirements/`; the requirements agent's definition allows
writes there (a repo-local convention, not a config key) and it still
returns the spec verbatim. Trivial tasks (small fixes, renames, doc/config changes) skip the
leg.

The phase is soft and ungated: it emits no marker and no gate. The only
enforcement surface is the loop cap (`maxRequirementsRounds`, default 2,
counted in `requirementsRounds` and the total dispatch budget, waived
dispatches exempt) and the injected policy prose
(`requirementsPhaseSection` in `src/policy/policy.ts`, appended under the
`planUserReview` precedent). The leg is not a pipeline stage in the
mechanical `PIPELINE:` successor logic beyond the requirements→planner edge
(`nextStage` in `src/state/state.ts`, keyed on the optional `PipelineStages.requirements`
name); a requirements dispatch in a still-dormant session is admitted without
engaging enforcement: the planner dispatch that follows engages and runs the
full chain.

## Test-overlap corroboration (opt-in)

`requireTestOverlap: true` (default `false`) corroborates a first-sight
`GATE: PASS` with change-set overlap: the tests that ran must relate to the
files the task changed. Two capture surfaces feed the evidence tracker
(`src/policy/evidence.ts`, `src/policy/evidence-hits.ts`; the pure computation lives in
`src/policy/overlap.ts`):

- Executed test files: path-like tokens from the exit-0 bash/shell command
  line and from the command's stdout window (tail-capped at 64 KB, scanned
  and discarded, never retained), classified as test files by the
  `testOverlapTestFilePattern` regex list (cross-ecosystem defaults:
  JS/TS, Python, Go, Rust, Java/Kotlin, Ruby, C/C++).
- Touched files: the write/edit target paths of the parent and its pipeline
  children, recorded per task window.

At PASS evaluation (`computeOverlapFields` in `src/dispatch/verdict-capture.ts`) the
overlap computes beside the ordinary evidence stamp. An empty touched set or
an executed set with no extractable tokens journals `skipped` and today's
evidence behavior stands; a touched set entirely matching
`testOverlapExempt` globs journals `exempt: true`. A zero-overlap verdict
under `gateEvidence: "enforce"` forces `passVerified = false`: the gate
stays red, `unverifiedPass` is stamped, and the ordinary
unverified-PASS/escalation/waiver ladder asks the human (no new block
path). Under `flag` the event is stamped `overlap` but still flips. The
computation is fail-open: an error journals `type:"error"` and leaves gate
behavior byte-identical to the no-overlap path. The evidence rides the
`type:"gate"` journal row as `overlap` ([persistence](persistence.md)).
