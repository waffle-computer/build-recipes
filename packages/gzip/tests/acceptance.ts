import { linuxAcceptance } from "../../../tools/acceptance/linux-cases.ts"
import {
  assert,
  commandRequest,
  expectExecution,
  expectExit,
  type FamilyAcceptanceCase,
  type FamilyAcceptanceSession,
} from "../../../tools/acceptance/session.ts"
import { FAMILY } from "../../../tools/release-schema.ts"
import lock from "../sources.lock.json" with { type: "json" }
import { lines, PACKED_BANANA } from "./fixtures.ts"
import { cases } from "./linux-cases.ts"
import recording from "./linux-recording.json" with { type: "json" }

const FOLDER = "/tmp/gzip-pipes"
const LAST_LINE = 99_999
/** Beside the outputs are the exit codes. 141 is the end by SIGPIPE, when `head` has read enough. */
const PIPES = [
  ["zcat big.gz | head -n 1; echo ${PIPESTATUS[*]}", "0 the 0 waffles of day 0\n141 0\n"],
  ["gzip -c big | head -c 0; echo ${PIPESTATUS[*]}", "141 0\n"],
  [
    "gzip -1 < big | gunzip | tail -n 1",
    lines(LAST_LINE + 1)
      .split("\n")
      .at(-2) + "\n",
  ],
  ["tar cf - folder | gzip | tar xzOf - folder/a", "waffle\n"],
  ["tar czf a.tgz folder && gzip -t a.tgz && gunzip a.tgz && tar tf a.tar", "folder/\nfolder/a\n"],
  ["gunzip < big.gz 2>&1 > /dev/full; echo $?", "\ngunzip: stdout: No space left on device\n1\n"],
] as const

async function runPipes(session: FamilyAcceptanceSession) {
  const { filesystem } = session
  await filesystem.mkdirp(`${FOLDER}/folder`)
  await filesystem.writeFile(`${FOLDER}/folder/a`, "waffle\n")
  await filesystem.writeFile(`${FOLDER}/big`, lines(LAST_LINE + 1))
  const bash = (script: string) => session.exec(commandRequest(["bash", "-c", script], FOLDER))
  expectExecution(await bash("gzip -k big"), 0, "")
  for (const [script, output] of PIPES) expectExecution(await bash(script), 0, output)
}

/**
 * What differs from the recording's 64-bit Linux with glibc: the C library says ELOOP in musl's words, and a `long` of
 * 32 bits prints an unknown checksum with 8 digits. A 32-bit gzip on Linux does that too.
 */
async function runDifferences(session: FamilyAcceptanceSession) {
  const { filesystem } = session
  const folder = "/tmp/gzip-differences"
  await filesystem.mkdirp(folder)
  const files = await filesystem.root("/")
  await files.symlink("nowhere", `${folder}/link`)
  await files.close()
  await filesystem.writeFile(`${folder}/banana.z`, PACKED_BANANA)
  const link = await session.exec(commandRequest(["gzip", "link"], folder))
  expectExecution(link, 1, "", "gzip: link: Symbolic link loop\n")
  const list = await session.exec(commandRequest(["gzip", "-lv", "banana.z"], folder))
  expectExit(list.exit, 0)
  const text = new TextDecoder().decode(list.stdout)
  assert(text.includes("\npack  ffffffff "), `gzip -lv: ${text}`)
}

export const gzipAcceptanceCases: readonly FamilyAcceptanceCase[] = [
  linuxAcceptance(FAMILY.GZIP, cases, recording, lock.upstream.archiveSha256),
  {
    name: "a link that is refused, and an unknown checksum",
    family: FAMILY.GZIP,
    run: runDifferences,
  },
  {
    name: "gzip in pipes with bash, head and tar",
    family: FAMILY.GZIP,
    needs: [FAMILY.BASH, FAMILY.COREUTILS, FAMILY.TAR],
    run: runPipes,
  },
]
