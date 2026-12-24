# Journal: catalog, replay, and tamper evidence

The journal is the plugin's only persistence edge: one SQLite database per
turnstile home that records every dispatch, gate transition, verdict, and
blocked call, restores state on restart, and carries the tamper-evidence
chain.

Parent: docs/index.md · Children: file-layout, entry-types, rotation, retention, replay, evidence, evidence-badge, chain, chain-verification, anchors, anchors-plugin-sink, migration · Siblings: architecture, usage

turnstile docs › journal

The state-machine view of the same journal (what replay restores into gate
state) lives in
[architecture/persistence.md](architecture/persistence.md).

## Runtime requirements

The journal's storage engine is the builtin `node:sqlite` module
(`DatabaseSync`), which ships unflagged from Node 22.13; the package's
`engines` floor matches. Full-text search is a probed capability, not a
requirement: on a runtime whose SQLite build lacks FTS5, search degrades to
a sequential scan over the same columns with the same row shape. The two
modes' match semantics differ slightly: the index mode is a tokenized
phrase match (punctuation in the query is matched as text, not parsed as
query syntax), while the scan mode is a case-insensitive substring match,
so a query matching only inside a word hits in scan mode only. The scan
mode is also the more thorough matcher for queries inside an unsegmented
script run (for example CJK text), which the tokenizer keeps as one token.

## Contents

| Card                                                   | File                                                             |
| ------------------------------------------------------ | ---------------------------------------------------------------- |
| File layout                                            | [journal/file-layout.md](journal/file-layout.md)                 |
| Entry-type catalog (64 types)                          | [journal/entry-types.md](journal/entry-types.md)                 |
| Rotation, per-session sinks, and the legacy file world | [journal/rotation.md](journal/rotation.md)                       |
| Retention (the database's size control)                | [journal/retention.md](journal/retention.md)                     |
| Replay on restart                                      | [journal/replay.md](journal/replay.md)                           |
| Evidence: freshness, status view, emitter              | [journal/evidence.md](journal/evidence.md)                       |
| Badge staleness and the git hook family                | [journal/evidence-badge.md](journal/evidence-badge.md)           |
| Tamper evidence: the hash chain                        | [journal/chain.md](journal/chain.md)                             |
| Tamper evidence: chain verification                    | [journal/chain-verification.md](journal/chain-verification.md)   |
| Tamper evidence: anchors and verification sinks        | [journal/anchors.md](journal/anchors.md)                         |
| Tamper evidence: the `{plugin}` anchor sink contract   | [journal/anchors-plugin-sink.md](journal/anchors-plugin-sink.md) |
| Migration cutover: converting the file journals        | [journal/migration.md](journal/migration.md)                     |
| Pruning the converted sources (`migrate --prune`)      | [journal/migrate-prune.md](journal/migrate-prune.md)             |
