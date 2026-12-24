# Differential characterization harness: worked example

`npm run test:differential` drives HEAD's `src/` through identical inputs
and records the outputs cell by cell, so a behavior snapshot is produced
by a command, not by eye. It is the command behind a "behavior-preserving"
claim; this section shows what a run
prints and how to read it.

The harness is sqlite-only `mode=self`: it records HEAD's outputs only.
The former `--ref` cross-worktree comparison is dropped; its reference
predates the SQLite journal (one database per home, no per-tree file set
to point a ref worktree at). Cross-tree equivalence returns at a later
ref-repoint, and the ref-era drift-tolerance rules (skip on absent ref,
`NEW-IN-HEAD`/`REMOVED-IN-HEAD` cells, diff divergence, re-pointing
`--ref`) return with it.

Parent: docs/usage.md · Children: none · Siblings: markers, install-opencode, install-opencode-clone, install-opencode-agents, install-opencode-skills, install-claude-code, cli, features, configuration, configuration-reference, waivers, approvals-escalation, worked-session, worked-session-continued, field-tested, sandboxed-e2e, sandboxed-e2e-real

turnstile docs › usage › differential-characterization

### Running it

```sh
# every scenario
npm run test:differential

# one scenario
npm run test:differential -- --scenario prov
```

Scenario names: `config`, `markers`, `replay`, `dispatch`, `journal`,
`prov`, `envelope`, `token-usage`, or `all` (the default).

### A passing run

Captured on this repo at 0.12.0 (the output shape is unchanged in current
releases), trimmed:

```text
> opencode-turnstile@0.12.0 test:differential
> node --experimental-strip-types scripts/differential.mjs

differential: mode=self (HEAD, /path/to/turnstile)

## config: PASS (cells=1100)

## markers: PASS (cells=13)

## replay: PASS (cells=7)

## dispatch: PASS (cells=5)

## journal: PASS (cells=18)

## prov: PASS (cells=12)

## envelope: PASS (cells=20)

## token-usage: PASS (cells=6)
DIFFERENTIAL: mode=self PASS scenarios=8 cells=1181
```

What each line means:

- `differential: mode=self (HEAD, <repo root>)`: the run banner. Pure
  scenarios (`config`, `markers`) execute in-process; the stateful ones
  (`replay`, `dispatch`, `journal`, `prov`, `envelope`, `token-usage`)
  run one subprocess per scenario against HEAD's `src/`, each isolated in
  a temporary turnstile home.
- `## <scenario>: PASS (cells=<n>)`: one block per scenario. A **cell**
  is one input probe plus its full serialized result: `config` probes
  every scalar `defaultConfig()` key against a fixed matrix, which is why
  that scenario alone has 1100 cells; the others key on their own surface
  (`journal` by entry type and per-type occurrence, `replay` by fixture
  name).
- `DIFFERENTIAL: mode=self PASS scenarios=8 cells=1181`: the
  machine-parseable summary. Exit 0 only when no scenario failed.

### A failing run (illustrative)

A scenario fails when its driver crashes or returns an unparseable
result; the failure prints as a `note:` line under the scenario block,
and the summary names the failed scenarios and exits 1:

```text
## prov: FAIL (cells=0)
note: driver error (DRIVER_CRASH): …
DIFFERENTIAL: mode=self FAIL scenarios=8 cells=1180 failed=1 [prov]
```
