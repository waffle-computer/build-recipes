import { interactiveMerge } from "./interactive.ts"
import { linuxAcceptance } from "../../../tools/acceptance/linux-cases.ts"
import type { FamilyAcceptanceCase } from "../../../tools/acceptance/session.ts"
import { FAMILY } from "../../../tools/release-schema.ts"
import lock from "../sources.lock.json" with { type: "json" }
import { direct, shell } from "./linux-cases.ts"
import recording from "./linux-recording.json" with { type: "json" }
import { sessions } from "./sdiff-sessions.ts"
import { pagerErrors, terminalColors } from "./terminal.ts"

const family = FAMILY.DIFFUTILS
const source = lock.upstream.archiveSha256
const recorded = (start: number, end?: number) => ({
  ...recording,
  cases: recording.cases.slice(start, end),
})

export const ownCases: readonly FamilyAcceptanceCase[] = [
  linuxAcceptance(family, direct, recorded(0, direct.length), source),
  { family, name: "diff resets terminal color on SIGINT and SIGPIPE", run: terminalColors },
]
export const diffutilsAcceptanceCases = ownCases.concat([
  {
    family,
    name: `sdiff merges in a terminal as on Linux, ${sessions.length} sessions`,
    needs: [FAMILY.DASH],
    run: interactiveMerge,
  },
  {
    ...linuxAcceptance(family, shell, recorded(direct.length), source),
    needs: [FAMILY.DASH],
  },
  {
    family,
    name: "diff with a missing pager or a closed pipe",
    needs: [FAMILY.DASH],
    run: pagerErrors,
  },
])
