# Journal: catalog, replay, and tamper evidence

The journal is the plugin's only persistence edge. It lives outside the
repo under the turnstile home `~/.turnstile` (override with the
absolute-only `TURNSTILE_HOME`; the OpenCode family under
`opencode/`, the Claude Code adapter's under `claude-code/`; see
[journal/file-layout.md](journal/file-layout.md)). This document is the
developer reference for the file layout, the entry-type catalog, rotation
(the legacy file machinery), retention (the database's size control),
replay, tamper evidence, and the migration that converts the legacy file
journals into the database (with the two fail-closed startup guards). The
state-machine view lives in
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

| Section                                                                                     | File                                             |
| ------------------------------------------------------------------------------------------- | ------------------------------------------------ |
| File layout                                                                                 | [journal/file-layout.md](journal/file-layout.md) |
| Entry-type catalog (50 types)                                                               | [journal/entry-types.md](journal/entry-types.md) |
| Rotation and per-session sinks (the legacy/migration layout; the file machinery is deleted) | [journal/rotation.md](journal/rotation.md)       |
| Retention (the database's size control)                                                     | [journal/retention.md](journal/retention.md)     |
| Replay on restart                                                                           | [journal/replay.md](journal/replay.md)           |
| Tamper evidence: the hash chain                                                             | [journal/chain.md](journal/chain.md)             |
| Tamper evidence: anchors and verification sinks                                             | [journal/anchors.md](journal/anchors.md)         |
| Migration cutover and the fail-closed startup guards                                        | [journal/migration.md](journal/migration.md)     |
