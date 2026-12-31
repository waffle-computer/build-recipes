import sources from "../../packages/binutils/sources.lock.json" with { type: "json" }
import { cases } from "../../packages/binutils/tests/linux-cases.ts"
import recording from "../../packages/binutils/tests/linux-recording.json" with { type: "json" }
import { linuxAcceptance, type LinuxRecording } from "../acceptance/linux-cases.ts"
import {
  assert,
  commandRequest,
  expectExit,
  type FamilyAcceptanceCase,
  type FamilyAcceptanceSession,
} from "../acceptance/session.ts"
import { FAMILY } from "../release-schema.ts"

const FOLDER = "/accept-binutils"
const STRINGS = "/usr/bin/strings"

/** Errors that differ from a 64-bit Linux with glibc, up to the usage text that follows some of them. */
const OTHER_ERRORS: readonly (readonly [args: readonly string[], message: string])[] = [
  // Without glibc, Binutils uses its own getopt. glibc's puts '' around the option.
  [["--no-such-option"], `${STRINGS}: unrecognized option \`--no-such-option'\nUsage: `],
  [["-q"], `${STRINGS}: invalid option -- q\nUsage: `],
  [["-n"], `${STRINGS}: option requires an argument -- n\nUsage: `],
  // The check for a length of more than 32 bits can't fail where `long` has 32 bits. 64-bit: "minimum
  // string length is too big: -3".
  [
    ["-n", "-3", STRINGS],
    `\n${STRINGS}: out of memory allocating 4294967294 bytes after a total of `,
  ],
  // musl's text for ELOOP. glibc: "Too many levels of symbolic links".
  [["loop"], `${STRINGS}: Warning: could not locate 'loop'.  reason: Symbolic link loop\n`],
]

async function runOtherErrors(session: FamilyAcceptanceSession): Promise<void> {
  await session.filesystem.mkdirp(FOLDER)
  const files = await session.runtime.filesystem.root(FOLDER)
  try {
    await files.symlink("loop", "loop")
  } finally {
    await files.close()
  }
  for (const [args, message] of OTHER_ERRORS) {
    const request = { ...commandRequest(["strings"], FOLDER), argv: [STRINGS].concat(args) }
    const { exit, stderr } = await session.exec(request)
    expectExit(exit, 1)
    const text = new TextDecoder().decode(stderr)
    assert(text.startsWith(message), `strings ${args.join(" ")}: ${JSON.stringify(text)}`)
  }
}

export const binutilsAcceptanceCases: readonly FamilyAcceptanceCase[] = [
  linuxAcceptance(
    FAMILY.BINUTILS,
    cases,
    // TypeScript gives every recorded folder the file names of all of them, as names that may be absent.
    recording as unknown as LinuxRecording,
    sources.upstream.archiveSha256,
  ),
  {
    name: "strings words errors as 32-bit systems without glibc do",
    family: FAMILY.BINUTILS,
    run: runOtherErrors,
  },
]
