/**
 * The migrate command's TypeScript entry: a four-line shim so the plain-JS
 * bridge (`scripts/migrate.mjs`) can run the TS engine via
 * `node --experimental-strip-types` (plain-JS scripts cannot import TS
 * source). All logic lives in the engine (`src/journal/migrate.ts`); this
 * file only forwards the process argv and applies the returned exit code.
 */
import { runMigrateCli } from "../src/journal/migrate.ts"

process.exitCode = await runMigrateCli(process.argv.slice(2))
