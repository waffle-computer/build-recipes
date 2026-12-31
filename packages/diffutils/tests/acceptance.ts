import { linuxAcceptance } from "../../../tools/acceptance/linux-cases.ts"
import type { FamilyAcceptanceCase } from "../../../tools/acceptance/session.ts"
import { FAMILY } from "../../../tools/release-schema.ts"
import lock from "../sources.lock.json" with { type: "json" }
import { comparisonCases, pagerCases } from "./linux-cases.ts"
import recording from "./linux-recording.json" with { type: "json" }
import { pagerErrors, terminalColors } from "./terminal.ts"

const family = FAMILY.DIFFUTILS
const source = lock.upstream.archiveSha256
const recorded = (start: number, end?: number) => ({
  ...recording,
  cases: recording.cases.slice(start, end),
})

export const ownCases: readonly FamilyAcceptanceCase[] = [
  linuxAcceptance(family, comparisonCases, recorded(0, comparisonCases.length), source),
  { family, name: "diff resets terminal color on SIGINT and SIGPIPE", run: terminalColors },
]
export const diffutilsAcceptanceCases = ownCases.concat([
  {
    ...linuxAcceptance(family, pagerCases, recorded(comparisonCases.length), source),
    needs: [FAMILY.DASH],
  },
  {
    family,
    name: "diff with a missing pager or a closed pipe",
    needs: [FAMILY.DASH],
    run: pagerErrors,
  },
])
