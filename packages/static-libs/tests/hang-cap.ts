import { STATIC_LIBRARY, type StaticLibrary } from "../../../tools/static-libraries.ts"

/** Hang caps, not speed targets: every library but OpenEXR finishes within a minute in CI. */
const HANG_CAP_MS = 300_000
/** OpenEXR's upstream suite alone runs up to 36 minutes in CI. */
const OPENEXR_HANG_CAP_MS = 2_400_000

export function testHangCapMs(library: StaticLibrary): number {
  return library === STATIC_LIBRARY.OPENEXR ? OPENEXR_HANG_CAP_MS : HANG_CAP_MS
}
