/**
 * The config command's TypeScript entry: a shim so the plain-JS bridge
 * (`scripts/config.mjs`) can run the TS engine via
 * `node --experimental-strip-types` (plain-JS scripts cannot import TS
 * source). All logic lives in the engine (`src/config/config-cli.ts`); this
 * file only forwards the process argv and applies the returned exit code.
 */
import { runConfigCli } from "../src/config/config-cli.ts"
process.exitCode = runConfigCli(process.argv.slice(2))
