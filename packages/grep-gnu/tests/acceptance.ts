import { linuxAcceptance } from "../../../tools/acceptance/linux-cases.ts"
import { FAMILY } from "../../../tools/release-schema.ts"
import lock from "../sources.lock.json" with { type: "json" }
import { cases } from "./linux-cases.ts"
import recording from "./linux-recording.json" with { type: "json" }

export const grepGnuAcceptanceCases = [
  linuxAcceptance(FAMILY.GREP_GNU, cases, recording, lock.upstream.grep.archiveSha256),
]
