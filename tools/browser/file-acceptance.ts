import sources from "../../packages/file/sources.lock.json" with { type: "json" }
import { cases, packed, TAR_ENTRY, tarArchive } from "../../packages/file/tests/linux-cases.ts"
import recording from "../../packages/file/tests/linux-recording.json" with { type: "json" }
import { linuxAcceptance, type LinuxRecording } from "../acceptance/linux-cases.ts"
import {
  commandRequest,
  expectExecution,
  type FamilyAcceptanceCase,
  type FamilyAcceptanceSession,
} from "../acceptance/session.ts"
import { FAMILY } from "../release-schema.ts"

const FOLDER = "/accept-file"
/** Stands for xz, which no family has. It answers only when it reads what an xz file starts with. */
const XZ_SCRIPT = "#!/usr/bin/dash\nread -r head\ncase $head in *7zXZ*) echo '#!/bin/sh' ;; esac\n"

/** TypeScript gives every recorded folder the file names of all of them, as names that may be absent. */
const recorded = recording as unknown as LinuxRecording

export const fileLinuxCases = linuxAcceptance(
  FAMILY.FILE,
  cases,
  recorded,
  sources.upstream.file.archiveSha256,
)

async function runOtherDecompressor(session: FamilyAcceptanceSession): Promise<void> {
  const { filesystem } = session
  const programs = `${FOLDER}/bin`
  await filesystem.mkdirp(programs)
  await filesystem.writeFile(`${FOLDER}/fox.xz`, Uint8Array.fromBase64(packed["fox.xz"]))
  await filesystem.writeFile(`${programs}/xz`, XZ_SCRIPT)
  const root = await filesystem.root("/")
  await root.chmod(`${programs}/xz`, 0o755)
  await root.close()
  const request = commandRequest(["file", "-Z", "fox.xz"], FOLDER, { PATH: programs })
  const answer = "fox.xz: POSIX shell script, ASCII text executable\n"
  expectExecution(await session.exec(request), 0, answer)
}

async function runFifo(session: FamilyAcceptanceSession): Promise<void> {
  await session.filesystem.mkdirp(FOLDER)
  const archive = tarArchive("queue", TAR_ENTRY.FIFO, "")
  await session.filesystem.writeFile(`${FOLDER}/fifo.tar`, archive)
  const extract = commandRequest(["tar", "-xf", "fifo.tar"], FOLDER)
  expectExecution(await session.exec(extract), 0, "")
  const look = commandRequest(["file", "queue"], FOLDER)
  expectExecution(await session.exec(look), 0, "queue: fifo (named pipe)\n")
  const type = commandRequest(["file", "-b", "--mime-type", "queue"], FOLDER)
  expectExecution(await session.exec(type), 0, "inode/fifo\n")
}

export const fileAcceptanceCases: readonly FamilyAcceptanceCase[] = [
  fileLinuxCases,
  {
    name: "file starts another program to look inside a format that is not built in",
    family: FAMILY.FILE,
    needs: [FAMILY.DASH],
    run: runOtherDecompressor,
  },
  {
    name: "file names a pipe that tar made, without waiting for it",
    family: FAMILY.FILE,
    needs: [FAMILY.TAR],
    run: runFifo,
  },
]
