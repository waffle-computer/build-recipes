import { STATIC_LIBRARY, type StaticLibrary } from "../../../tools/static-libraries.ts"

/** How long a library's tests may run before they count as hung. These are not speed targets. */
export interface HangCaps {
  /** One guest program. It is shorter than `testMs`, so that the failure can name the program. */
  readonly guestMs: number
  /** One test: all of a library's programs, or one part of them. */
  readonly testMs: number
}

/** Every library without caps of its own finishes within about 3 minutes in CI. */
const HANG_CAPS: HangCaps = { guestMs: 480_000, testMs: 600_000 }

const SLOW_LIBRARY_HANG_CAPS: Readonly<Partial<Record<StaticLibrary, HangCaps>>> = {
  /** Its longest program, a test part of its own, took 16 minutes on a slow CI runner. */
  [STATIC_LIBRARY.OPENEXR]: { guestMs: 1_500_000, testMs: 2_400_000 },
  /** A part, of one long program or many short ones, takes 4 minutes on 4 CPUs of a busy machine. */
  [STATIC_LIBRARY.ONETBB]: { guestMs: 900_000, testMs: 1_200_000 },
}

export function hangCaps(library: StaticLibrary): HangCaps {
  return SLOW_LIBRARY_HANG_CAPS[library] ?? HANG_CAPS
}
