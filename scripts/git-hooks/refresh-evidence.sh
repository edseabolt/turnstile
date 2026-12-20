#!/bin/sh
# turnstile evidence auto-refresh body, shared by the post-commit,
# post-merge, and post-rewrite shims: after any head-moving operation,
# re-emit the evidence bundle only when the badge is stale. The emit is
# session-scoped: it binds only to the emitting session's own task (via the
# hook name passed through --hook), and without a session id it is skipped
# and journaled, never projected from the global journal tail. Evidence-only
# commits (the emit's own commit) are skipped by the emitter's walk-back,
# so this cannot loop. A volatile-only refresh (exit 3: only the emit
# timestamp and journal fields moved) is suppressed on post-merge by
# restoring the badge pair; the other hooks re-stamp as before.
[ -f scripts/evidence.mjs ] || exit 0

# Never stack a badge commit on top of an in-progress git operation
# (rebase, cherry-pick, merge): the operation owns HEAD until it finishes.
# On post-merge the merge that created MERGE_HEAD is already complete; git
# removes the file only after this hook returns.
# The state files live in the git dir, which in a linked worktree is
# .git/worktrees/<name>/, so resolve it instead of assuming .git/.
gitdir=$(git rev-parse --git-dir 2>/dev/null) || exit 0
for state in rebase-merge rebase-apply CHERRY_PICK_HEAD MERGE_HEAD; do
  # post-merge fires after the merge is complete from git's perspective:
  # git removes MERGE_HEAD only after this hook returns, so on that hook
  # alone MERGE_HEAD is stale state, not an in-progress operation. The
  # other state files still guard: a cherry-pick or rebase can
  # legitimately be in progress when post-merge runs.
  [ "$1" = "post-merge" ] && [ "$state" = "MERGE_HEAD" ] && continue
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
emit="node scripts/evidence.mjs --task latest --hook \"$1\" --out .turnstile/evidence.json --emit-if-stale"
# The badge pair's state before the emit: the post-merge suppression below
# may only undo the emit's own write, never a pre-existing dirty state.
pre=$(git status --porcelain -- .turnstile/evidence.json .turnstile/evidence.md)

# True when the badge pair's working-tree state is only plain tracked
# modifications (never an untracked or staged entry), so restoring from the
# index cannot lose anything but the emit's own write.
badge_pair_tracked_modified() {
  status=$(git status --porcelain -- .turnstile/evidence.json .turnstile/evidence.md)
  [ -n "$status" ] || return 1
  [ -z "$(printf '%s\n' "$status" | grep -v '^ M ')" ]
}

$emit >/dev/null 2>&1
rc=$?
if [ "$rc" -eq 3 ]; then
  # Exit 3 is the emitter's volatile-only signal: the rewrite moved only the
  # volatile fields, so committing it would stack a content-free badge commit
  # (after every pull whose merge commit was created elsewhere). On
  # post-merge, when the pair was clean before the emit and is a plain
  # tracked modification now, the diff is exactly the emit's own write, so
  # the pair is restored instead of committed. Every other hook keeps the
  # re-stamp: the post-commit re-stamp is what keeps multi-commit pull
  # requests non-amber in CI.
  if [ "$1" = "post-merge" ] && [ -z "$pre" ] && badge_pair_tracked_modified; then
    git checkout -- .turnstile/evidence.json .turnstile/evidence.md && exit 0
    # A failed restore falls through: on post-merge the MERGE_HEAD guard
    # below leaves the tree untouched, and the other hooks take the commit
    # path.
  fi
  rc=0
fi
[ "$rc" -eq 0 ] || {
  # The emit's own output is silenced (a stale badge is routine), but a
  # failing emitter must not vanish: name the command so running it by hand
  # shows the error.
  echo "turnstile: evidence auto-refresh failed; run it to see the error: $emit" >&2
  exit 0
}
# A pathspec commit is refused during a merge ("fatal: cannot do a
# partial commit during a merge."), and MERGE_HEAD is still on disk
# when post-merge runs, so the badge commit is skipped here: the
# volatile restore above undid the emit's own write, and any
# substantive refresh or pre-existing dirt is left untouched,
# deferring to the next commit's post-commit re-stamp.
if [ "$1" = "post-merge" ] && [ -e "$gitdir/MERGE_HEAD" ]; then
  exit 0
fi
# git status --porcelain covers both a tracked modification and the untracked
# first-time pair, so the initial badge commit is stacked too, not just
# refreshes of an already-committed badge.
if [ -n "$(git status --porcelain -- .turnstile/evidence.json .turnstile/evidence.md)" ]; then
  git add .turnstile/evidence.json .turnstile/evidence.md
  git commit -m "chore: refresh evidence badge" -- .turnstile/evidence.json .turnstile/evidence.md
fi