# Startup guards and open-path hard stops

The plugin's only fail-closed paths: two once-per-process setup guards and
the per-open database refusal guards.

Parent: docs/architecture.md · Children: none · Siblings: gates, gates-lifecycle, gates-dispatch, gates-tool, gates-modes, gates-review-credit, gates-opt-ins, hooks, hooks-session, hooks-tool, hooks-permission-events, claude-code, claude-code-gates, claude-code-review-capture, claude-code-plan-approval, claude-code-hooks, task-flow, persistence, persistence-cc, policy-injection, policy-injection-cc, policy-status-tail, security, invariants, positioning, migration (journal)

turnstile docs › architecture › startup-guards

Plugin setup runs two guards once per process, before the journaler is
constructed. They are the plugin's only fail-closed paths: the fail-open
contract governs hook bodies and still holds everywhere else. Both share
one bypass, `TURNSTILE_SKIP_STARTUP_GUARDS=1` (the documented escape hatch
for CI containers that intentionally start empty or read-only):

- **Migration guard**: when the database is absent or holds zero `entries`
  rows and any manifest legacy file exists at the resolved home or the
  legacy roots, or the user config file exists (a config-only install), the
  session start fails with one actionable message:
  `turnstile: existing file journal detected at <path>; run
"opencode-turnstile migrate" before starting.` A config-only install
  names the file as the user config instead:
  `turnstile: existing user config detected at <path>; …`. A root recorded
  as migrated in `meta` does not re-fire the guard (a completed migration
  with zero converted rows stays quiet; the config conversion stamps the
  config file's own meta row, so a migrated config-only install passes on
  every later start), and a database that already holds entries is left
  alone. The guard cannot fire after
  [migration](../journal/migration.md)'s `--prune` pass: a pruned install
  has neither legacy manifest files nor an absent or empty database.
- **Writability probe**: the database is opened and must take writes. On
  failure (bad path, permissions, read-only home, corrupted file) the
  session start fails naming the path and the errno, with advice that
  matches the failure class: `<db path> not writable: <errno>; fix
permissions or set TURNSTILE_HOME` for an errno failure; for a failure
  without one (a corrupted or foreign database file, whose own detail is
  carried in place of the errno) `<db path> not writable: <detail>; resolve
the error detail above or set TURNSTILE_HOME`. A fresh install with no
  legacy files creates its database here and runs normally.

Because the probe runs every session start, a session that went degraded
mid-flight is announced at the next start: either the probe now fails (the
cause persists), or the probe passes but the persisted dropped-writes
counter is non-zero and surfaces a one-line notice
(`turnstile: previous session dropped N journal writes (degraded); see
"opencode-turnstile status"`). The counter is read by the guards and reset
only after the announcement is delivered (journaled and toasted), so N is
the window since the last announcement, a clean window announces nothing,
and a crash between the announcement and its reset repeats the
announcement at the next start rather than losing it.

## The open guards

Every database open runs the guards its path admits: a fresh init runs the
foreign-table guard, a stamped file the version and shape guards, a
read-only peek the version and shape guards. The version guard refuses a
stamp this build does not carry, the foreign-table guard refuses a file
holding tables turnstile does not create, and the table-shape guard
(`assertTableShapes` in `src/journal/shape-guard.mjs`) compares every core
table's `PRAGMA table_info` columns against the column map `schema.mjs`
derives from the DDL. The shape guard catches a database whose stamp and
tables disagree: a file written by a source tree where the version bump
and the DDL change landed in different edits (the hook-fired open of a
mid-implementation tree), a mixed-version install, or a hand edit. The
refusal names the mismatched table, both column lists, and the fix:
`turnstile: database at <path> is stamped schema version N, but its
<table> table has columns (<actual>) where this build declares
(<expected>). The stamp and the tables disagree. Move or delete the file
and re-run setup.` The guard is stamped-file prevention, not a check of
the fresh-init path: a versionless file that already holds tables is
adopted by the fresh init (foreign-table guard aside) and re-stamped with
the current version over whatever shapes it carries, so a wrong-shaped
table there is detected on the next open, not prevented. The evidence
auto-refresh hook avoids creating such a file: it skips the re-emit while
`src/journal/schema.mjs` or `scripts/db.mjs` is dirty in the working tree.
