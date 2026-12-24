# Badge staleness and the git hook family

How a committed evidence badge is judged stale (a code commit landed and
nobody has re-emitted since) and how the shipped git hooks keep it fresh.

Parent: docs/journal/evidence.md · Children: none · Siblings: file-layout, entry-types, rotation, retention, replay, evidence, chain, chain-verification, anchors, anchors-plugin-sink, migration

turnstile docs › journal › evidence-badge

The PR posting job compares the committed evidence's newest journaled
timestamp (the plan/verdict, tests, or emit-time event; every artifact write
journals an `event:"emit"` row that lands in the artifact as `emittedAt`)
with the latest commit that could have changed code, found by walking back
from the PR head to the first commit touching anything outside
`.turnstile/`. Badge staleness therefore means exactly one thing: a code
commit landed and nobody has re-emitted since; the normal re-emit → commit →
push cycle is never flagged, on merge commits and mixed commits included.
The emitter scopes its read to the task's session tree (see
[evidence.md](evidence.md)), so
another agent's journal activity on the same machine cannot refresh the
badge's freshness signal.

The same rule also runs locally: `scripts/evidence.mjs --emit-if-stale`
(requires `--out`) performs the identical walk-back over git history and
skips the write when the badge is still fresh and the on-disk artifact
still matches the fresh document's substantive projection, so re-running it
after every head-moving operation is safe and cannot loop; the skip still
journals the emit row, which is what clears the landing gate's freshness
flag. The shipped git hooks (activate once per clone: `npm run init` does this
on a fresh clone, or run `npm run hooks`)
invoke it after every head-moving operation: `post-commit` after a commit,
`post-merge` after a pull or merge, and `post-rewrite` after a rebase or
amend. Each stacks an evidence-only refresh commit only when the badge
changed. One exception: after a fast-forward pull or merge, a refresh whose
diff is only the volatile fields (the emit timestamp and the journal head) is
restored rather than committed, so a pull never stacks a content-free
badge commit, fast-forward or divergent (the in-progress guard exempts
MERGE_HEAD on post-merge, so the volatile-only restore applies there),
and the other hooks keep the re-stamp. A substantive refresh on a
divergent pull still defers to the next commit: the commit path is
skipped while MERGE_HEAD exists, because git refuses a partial commit
during a merge, and the next commit's re-stamp covers it. On a pull-request branch merged
from base, re-run the emit without `--emit-if-stale` (the staleness gate would
skip: the suppressed run's emit row already postdates the merge) and commit
both files before pushing, or CI's staleness notice reads amber. The CI
walk-back is the API-based mirror of this canonical local rule (the publish
job has no checkout, so it cannot run the script); the shared parameters
are pinned together by `tests/cli/script-defaults.test.ts`.

One workflow detail: validation runs on the pull request itself, while the
comment posts from a trusted `pull_request_target` run; GitHub asks a
maintainer to approve that run for a first-time contributor's fork PR, so an
outside contributor's first badge can sit pending. The alternative is a job
that executes contributor code holding a write token.

Post-emit journal rows are not staleness. The emit itself appends rows
(the emit event and the evidence bundle), and ordinary activity keeps
advancing the live journal afterward, so the artifact's `journal.head` is
always the head at emit time. The staleness rule is commit-based by
design: the posting job has no journal access, and the local fresh-skip's
substantive projection deliberately excludes the journal block, so this
drift never forces a re-emit. The re-affirmation emit row, not the
journal head, is the freshness signal the landing gate reads.
