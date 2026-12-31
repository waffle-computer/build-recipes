import sources from "../../packages/binutils/sources.lock.json" with { type: "json" }
import { cases } from "../../packages/binutils/tests/linux-cases.ts"
import recording from "../../packages/binutils/tests/linux-recording.json" with { type: "json" }
import { linuxAcceptance, type LinuxRecording } from "../acceptance/linux-cases.ts"
import { FAMILY } from "../release-schema.ts"

/** TypeScript gives every recorded folder the file names of all of them, as names that may be absent. */
const recorded = recording as unknown as LinuxRecording

export const stringsLinuxCases = linuxAcceptance(
  FAMILY.BINUTILS,
  cases,
  recorded,
  sources.upstream.archiveSha256,
)
