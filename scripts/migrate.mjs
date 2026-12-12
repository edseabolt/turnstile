#!/usr/bin/env node
// Thin bridge for the migrate subcommand: plain-JS scripts cannot import TS
// source, so this spawns the TS engine entry (scripts/migrate-main.ts, which
// forwards to src/journal/migrate.ts) with --experimental-strip-types, the
// same driver-spawn precedent scripts/differential.mjs uses. Arguments are
// forwarded verbatim (--dry-run, --prune, --home <dir>); stdio is inherited
// so the engine's report and errors surface directly, and the child's exit
// code is returned verbatim.

import { spawnSync } from "node:child_process"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const here = dirname(fileURLToPath(import.meta.url))
const engineEntry = join(here, "migrate-main.ts")

const res = spawnSync(
  process.execPath,
  ["--experimental-strip-types", engineEntry, ...process.argv.slice(2)],
  {
    stdio: "inherit",
  },
)
if (res.error !== undefined) {
  process.stderr.write(`migrate: cannot spawn the engine: ${res.error.message}\n`)
  process.exit(1)
}
process.exit(res.status ?? 1)
