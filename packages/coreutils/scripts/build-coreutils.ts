import { buildChecksums } from "./build-checksums.ts"
import { buildClear } from "./build-clear.ts"
import { buildUtilities } from "./build-utilities.ts"
import { buildEcho } from "./build-echo.ts"
import { buildDate } from "./build-date.ts"
import { buildSleep } from "./build-sleep.ts"

if (!process.env.COREUTILS_ARTIFACTS) {
  await buildClear()
  buildEcho()
  buildDate()
  buildSleep()
  buildUtilities()
  buildChecksums()
}
await import("./build.ts")
