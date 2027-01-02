import { Signal } from "../../../tools/acceptance/launch.ts"
import { linuxAcceptance } from "../../../tools/acceptance/linux-cases.ts"
import {
  assert,
  commandRequest,
  expectExecution,
  expectExit,
  openInput,
  stdinCommandRequest,
  type FamilyAcceptanceCase,
  type FamilyAcceptanceSession,
} from "../../../tools/acceptance/session.ts"
import { FAMILY } from "../../../tools/release-schema.ts"
import lock from "../sources.lock.json" with { type: "json" }
import { cases } from "./linux-cases.ts"
import recording from "./linux-recording.json" with { type: "json" }

const folder = "/tmp/interrupt-patch"
const decoder = new TextDecoder()

async function names(filesystem: FamilyAcceptanceSession["filesystem"]) {
  const root = await filesystem.root("/")
  try {
    const pages = await Array.fromAsync(root.readdir(folder))
    return pages.flat().map(({ name }) => decoder.decode(name))
  } finally {
    await root.close()
  }
}

/** Patch spools a pipe to disk before applying it. Leave the pipe open until the temporary file exists. */
async function interrupt(session: FamilyAcceptanceSession) {
  const { filesystem } = session
  await filesystem.mkdirp(folder)
  const path = `${folder}/file`
  await filesystem.writeFile(path, "original\n")
  const input = openInput()
  const request = commandRequest(["patch", "-p0"], folder, { TMPDIR: folder })
  const running = session.spawn({ ...request, stdin: input.stdin })
  await input.write("--- file\n+++ file\n@@ -1 +1 @@\n-original\n+changed\n")
  const deadline = Date.now() + 30_000
  while ((await names(filesystem)).length === 1) {
    assert(Date.now() < deadline, "No temporary input file appeared")
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  await running.signal(Signal.SIGINT)
  const exit = await running.exit
  assert(exit.kind === "signaled" && exit.code === Signal.SIGINT, JSON.stringify(exit))
  assert((await names(filesystem)).join() === "file", "A temporary file survived SIGINT")
  assert(decoder.decode(await filesystem.readFile(path)) === "original\n", "SIGINT changed file")
}

async function roundTrip(session: FamilyAcceptanceSession) {
  const cwd = "/tmp/patch-round-trip"
  for (const dir of ["before", "after"]) await session.filesystem.mkdirp(`${cwd}/${dir}/sub`)
  await session.filesystem.writeFile(`${cwd}/before/sub/name`, "one\ntwo\n")
  await session.filesystem.writeFile(`${cwd}/after/sub/name`, "one\nthree\n")
  await session.filesystem.writeFile(`${cwd}/before/obsolete`, "gone\n")
  await session.filesystem.writeFile(`${cwd}/after/added`, "new\n")
  const diff = (flags: string) =>
    session.exec(commandRequest(["diff", flags, "before", "after"], cwd))
  const delta = await diff("-ruN")
  expectExit(delta.exit, 1)
  const patch = stdinCommandRequest(["patch", "-s", "-p1", "-d", "before"], delta.stdout, cwd)
  expectExecution(await session.exec(patch), 0, "")
  expectExecution(await diff("-r"), 0, "")
}

export const patchAcceptanceCases: readonly FamilyAcceptanceCase[] = [
  linuxAcceptance(FAMILY.PATCH, cases, recording, lock.upstream.archiveSha256),
  {
    name: "SIGINT removes temporary input and preserves the original",
    family: FAMILY.PATCH,
    run: interrupt,
  },
  {
    name: "apply a recursive diff from GNU diffutils",
    family: FAMILY.PATCH,
    needs: [FAMILY.DIFFUTILS],
    run: roundTrip,
  },
]
