#!/bin/sh
# turnstile evidence auto-refresh body, shared by the post-commit,
# post-merge, and post-rewrite shims: after any head-moving operation,
# re-emit the evidence bundle only when the badge is stale. Evidence-only
# commits (the emit's own commit) are skipped by the emitter's walk-back,
# so this cannot loop.
[ -f scripts/evidence.mjs ] || exit 0

# Never stack a badge commit on top of an in-progress git operation
# (rebase, cherry-pick, merge): the operation owns HEAD until it finishes.
# The state files live in the git dir, which in a linked worktree is
# .git/worktrees/<name>/, so resolve it instead of assuming .git/.
gitdir=$(git rev-parse --git-dir 2>/dev/null) || exit 0
for state in rebase-merge rebase-apply CHERRY_PICK_HEAD MERGE_HEAD; do
  [ -e "$gitdir/$state" ] && exit 0
done

# A mid-implementation change set can hold the schema version and the DDL
# in disagreement; a hook-fired open then writes a hybrid database into
# the live home that no later open can reconcile. Skip the re-emit while
# the schema sources are dirty; the shape guard at open catches any hybrid
# that predates this skip.
if [ -n "$(git status --porcelain -- src/journal/schema.mjs scripts/db.mjs)" ]; then
  echo "turnstile: schema sources dirty; skipping the evidence auto-refresh" >&2
  exit 0
fi

# The emitter command is single-sourced so the failure hint below names the
# same invocation the hook runs.
emit="node scripts/evidence.mjs --task latest --out .turnstile/evidence.json --emit-if-stale"
$emit >/dev/null 2>&1 || {
  # The emit's own output is silenced (a stale badge is routine), but a
  # failing emitter must not vanish: name the command so running it by hand
  # shows the error.
  echo "turnstile: evidence auto-refresh failed; run it to see the error: $emit" >&2
  exit 0
}
# git status --porcelain covers both a tracked modification and the untracked
# first-time pair, so the initial badge commit is stacked too, not just
# refreshes of an already-committed badge.
if [ -n "$(git status --porcelain -- .turnstile/evidence.json .turnstile/evidence.md)" ]; then
  git add .turnstile/evidence.json .turnstile/evidence.md
  git commit -m "chore: refresh evidence badge" -- .turnstile/evidence.json .turnstile/evidence.md
fi