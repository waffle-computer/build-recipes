import { linuxAcceptance } from "../../../tools/acceptance/linux-cases.ts"
import { FAMILY } from "../../../tools/release-schema.ts"
import lock from "../sources.lock.json" with { type: "json" }
import { cases } from "./linux-cases.ts"
import recording from "./linux-recording.json" with { type: "json" }

export const libarchiveCases = [
  linuxAcceptance(FAMILY.LIBARCHIVE, cases, recording, lock.upstream.libarchive.archiveSha256),
]
