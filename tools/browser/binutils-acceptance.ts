import sources from "../../packages/binutils/sources.lock.json" with { type: "json" }
import { cases } from "../../packages/binutils/tests/linux-cases.ts"
import recording from "../../packages/binutils/tests/linux-recording.json" with { type: "json" }
import { linuxAcceptance, type LinuxRecording } from "../acceptance/linux-cases.ts"
import {
  assert,
  commandRequest,
  expectExecution,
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

/**
 * Text after one character of four bytes. `strings` keeps a character in a `long`, so where that has 32 bits ff ff ff ff
 * is the end of the file. 64-bit Linux prints "after" for every one.
 */
const FIRST_CHARACTERS = [
  { encoding: "L", first: [0xff, 0xff, 0xff, 0xff], stdout: "" },
  { encoding: "B", first: [0xff, 0xff, 0xff, 0xff], stdout: "" },
  { encoding: "L", first: [0xfe, 0xff, 0xff, 0xff], stdout: "after\n" },
  { encoding: "B", first: [0xff, 0xff, 0xff, 0xfe], stdout: "after\n" },
] as const

function utf32(text: string, isLittle: boolean): number[] {
  return Array.from(text, (character) => character.charCodeAt(0)).flatMap((code) =>
    isLittle ? [code, 0, 0, 0] : [0, 0, 0, code],
  )
}

const stringsRequest = (args: readonly string[]) => ({
  ...commandRequest(["strings"], FOLDER),
  argv: [STRINGS].concat(args),
})

async function checkErrors(session: FamilyAcceptanceSession): Promise<void> {
  for (const [args, message] of OTHER_ERRORS) {
    const { exit, stderr } = await session.exec(stringsRequest(args))
    expectExit(exit, 1)
    const text = new TextDecoder().decode(stderr)
    assert(text.startsWith(message), `strings ${args.join(" ")}: ${JSON.stringify(text)}`)
  }
}

async function checkFirstCharacters(session: FamilyAcceptanceSession): Promise<void> {
  for (const { encoding, first, stdout } of FIRST_CHARACTERS) {
    const text = utf32("after", encoding === "L")
    await session.filesystem.writeFile(
      `${FOLDER}/text`,
      Uint8Array.from(text.toSpliced(0, 0, ...first)),
    )
    expectExecution(await session.exec(stringsRequest(["-e", encoding, "text"])), 0, stdout)
  }
}

async function runDifferences(session: FamilyAcceptanceSession): Promise<void> {
  await session.filesystem.mkdirp(FOLDER)
  const files = await session.runtime.filesystem.root(FOLDER)
  try {
    await files.symlink("loop", "loop")
  } finally {
    await files.close()
  }
  await checkErrors(session)
  await checkFirstCharacters(session)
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
    name: "strings where it differs from 64-bit Linux with glibc",
    family: FAMILY.BINUTILS,
    run: runDifferences,
  },
]
