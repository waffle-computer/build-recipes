import { linuxAcceptance } from "../../../tools/acceptance/linux-cases.ts"
import type { FamilyAcceptanceCase } from "../../../tools/acceptance/session.ts"
import { FAMILY } from "../../../tools/release-schema.ts"
import lock from "../sources.lock.json" with { type: "json" }
import { cases, standalone } from "./linux-cases.ts"
import recording from "./linux-recording.json" with { type: "json" }

function compare(start: number, end: number) {
  const answers = { source: recording.source, cases: recording.cases.slice(start, end) }
  return linuxAcceptance(FAMILY.GAWK, cases.slice(start, end), answers, lock.upstream.archiveSha256)
}

export const gawkAcceptanceCases: readonly FamilyAcceptanceCase[] = [
  compare(0, standalone.length),
  { ...compare(standalone.length, cases.length), needs: [FAMILY.DASH, FAMILY.COREUTILS] },
]
