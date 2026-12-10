#!/usr/bin/env node
// Thin bridge for the config subcommand: plain-JS scripts cannot import TS
// source, so this spawns the TS engine entry (scripts/config-main.ts, which
// forwards to src/config/config-cli.ts) with --experimental-strip-types, the
// same spawn-TS precedent scripts/migrate.mjs uses. Arguments are forwarded
// verbatim (`show [--json]`, `set <key> <value>`); stdio is inherited so the
// engine's output and errors surface directly, and the child's exit code is
// returned verbatim.
import { spawnSync } from "node:child_process"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
const here = dirname(fileURLToPath(import.meta.url))
const engineEntry = join(here, "config-main.ts")
const res = spawnSync(
  process.execPath,
  ["--experimental-strip-types", engineEntry, ...process.argv.slice(2)],
  {
    stdio: "inherit",
  },
)
if (res.error !== undefined) {
  process.stderr.write(`config: cannot spawn the engine: ${res.error.message}\n`)
  process.exit(1)
}
process.exit(res.status ?? 1)
