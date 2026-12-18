import { STATIC_LIBRARY, type StaticLibrary } from "../../../tools/static-libraries.ts"

/** Hang caps, not speed targets: no other library takes more than 90 seconds in CI. */
const HANG_CAP_MS = 300_000

const SLOW_LIBRARY_HANG_CAP_MS: Partial<Readonly<Record<StaticLibrary, number>>> = {
  /** Its upstream suite takes 26 minutes on a fast CI runner, 1.7 times that on a slow one. */
  [STATIC_LIBRARY.OPENEXR]: 3_600_000,
  /** One shard takes up to 2 minutes in CI and 4 minutes on 4 CPUs of a busy machine. */
  [STATIC_LIBRARY.ONETBB]: 1_200_000,
}

export function testHangCapMs(library: StaticLibrary): number {
  return SLOW_LIBRARY_HANG_CAP_MS[library] ?? HANG_CAP_MS
}
