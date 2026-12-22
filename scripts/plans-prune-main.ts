/**
 * The plans-prune command's TypeScript entry: a four-line shim so the CLI
 * spawn (bin/cli.mjs) can run the TS engine via
 * `node --experimental-strip-types` (the spawn-TS precedent
 * scripts/migrate-main.ts sets). All logic lives in the engine
 * (src/gates/plans-prune.ts); this file only forwards the process argv and
 * applies the returned exit code.
 */
import { runPlansPruneCli } from "../src/gates/plans-prune.ts"

process.exitCode = runPlansPruneCli(process.argv.slice(2))
