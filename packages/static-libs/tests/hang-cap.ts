import { STATIC_LIBRARY, type StaticLibrary } from "../../../tools/static-libraries.ts"

/** Hang caps, not speed targets: every library but OpenEXR finishes within a minute in CI. */
const HANG_CAP_MS = 300_000
/** OpenEXR's upstream suite takes 26 minutes on a fast CI runner, 1.7 times that on a slow one. */
const OPENEXR_HANG_CAP_MS = 3_600_000

export function testHangCapMs(library: StaticLibrary): number {
  return library === STATIC_LIBRARY.OPENEXR ? OPENEXR_HANG_CAP_MS : HANG_CAP_MS
}
