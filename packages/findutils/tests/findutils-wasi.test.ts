import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, expect, test } from "bun:test"
import { createRuntime } from "@waffle-os/runtime"
import type { ProgramPackage } from "@waffle-os/runtime/programs"
import {
  RedirectKind,
  Signal,
  type LaunchRequest,
  type Redirect,
} from "../../../tools/acceptance/launch.ts"
import { launcherPackage } from "../../../tools/acceptance/launcher.ts"
import {
  commandRequest,
  expectExecution,
  expectExit,
  runFamilyAcceptance,
  withProgramAcceptance,
  type FamilyAcceptanceSession,
} from "../../../tools/acceptance/session.ts"
import {
  SPECIAL_FILES_PROGRAM,
  SpecialFile,
  specialFilesPackage,
} from "../../../tools/acceptance/special-files-guest.ts"
import { compileTestGuest } from "../../../tools/acceptance/test-guest.ts"
import { loadStagedProgramPackage } from "../../../tools/family-runtime-helpers.ts"
import { FAMILY } from "../../../tools/release-schema.ts"
import artifacts from "../package-artifacts.json" with { type: "json" }
import { root } from "../scripts/source.ts"
import { findutilsAcceptanceCases } from "./acceptance.ts"

const HANG_CAP_MS = 120_000
const FOLDER = "/workspace/café"
const TYPES = "/workspace/types"
const PATH = "/usr/bin:/bin"
/** The folder is the kernel's to know. `PWD` is only a word in the environment. */
const ENVIRONMENTS: readonly Record<string, string>[] = [
  { PATH },
  { PATH, PWD: "/forged/missing", QUOTES: "space ' quote \" =" },
]

const findutils = loadStagedProgramPackage({
  name: FAMILY.FINDUTILS,
  distDir: join(root, "dist"),
  programs: artifacts.programs,
})
const decoder = new TextDecoder()
const scratch = mkdtempSync(join(tmpdir(), "findutils-child-"))
let child: ProgramPackage

beforeAll(() => {
  const wasm = join(scratch, "child.wasm")
  compileTestGuest(join(import.meta.dirname, "child.c"), wasm)
  const bytes = readFileSync(wasm)
  child = {
    name: "findutils-child",
    programs: [
      { path: "/usr/bin/child", source: async () => bytes },
      { path: "/usr/bin/broken", source: async () => new TextEncoder().encode("no Wasm") },
    ],
  }
}, HANG_CAP_MS)

afterAll(() => rmSync(scratch, { recursive: true, force: true }))

async function withFindutils(
  verify: (session: FamilyAcceptanceSession) => Promise<void>,
  extra: readonly ProgramPackage[],
) {
  const runtime = createRuntime()
  try {
    const packages = ([findutils] as readonly ProgramPackage[]).concat(extra)
    await withProgramAcceptance({ runtime, packages, launcher: launcherPackage() }, verify)
  } finally {
    await runtime.dispose()
  }
}

const inFolder = (argv: readonly string[], env: Record<string, string> = { PATH }) => ({
  ...commandRequest(argv, FOLDER),
  env,
})

test(
  "find and xargs answer as on Linux",
  async () => {
    const runtime = createRuntime()
    try {
      const cases = findutilsAcceptanceCases.filter(({ needs }) => needs === undefined)
      await runFamilyAcceptance({ runtime, packages: [findutils], cases })
    } finally {
      await runtime.dispose()
    }
  },
  HANG_CAP_MS,
)

test(
  "both programs are there in /bin too",
  async () => {
    const runtime = createRuntime({ programs: { onDemand: [findutils] } })
    try {
      for (const name of ["find", "xargs"]) {
        const { stdout } = await runtime.run(`/bin/${name}`, ["--version"])
        expect(decoder.decode(stdout.bytes)).toStartWith(`${name} (GNU findutils) 4.11.0\n`)
      }
    } finally {
      await runtime.dispose()
    }
  },
  HANG_CAP_MS,
)

async function usesItsFolder(session: FamilyAcceptanceSession, env: Record<string, string>) {
  const { filesystem } = session
  const run = (argv: readonly string[]) => session.exec(inFolder(argv, env))
  expectExecution(await run(["find", "sub", "-type", "f"]), 0, "sub/hit.txt\n")
  expectExecution(await run(["find", "-files0-from", "roots", "-fprint0", "out"]), 0, "")
  expect(decoder.decode(await filesystem.readFile(`${FOLDER}/out`))).toBe("sub/hit.txt\0")
  expectExecution(await run(["xargs", "-a", "items", "find"]), 0, "sub\nsub/hit.txt\n")

  const environment = Object.entries(env).map((entry) => entry.join("="))
  const starts = [
    ["xargs", "-a", "items", "child", "context"],
    ["find", "sub", "-prune", "-exec", "child", "context", ";"],
  ]
  for (const argv of starts) {
    const result = await run(argv)
    expectExit(result.exit, 0)
    const [folder, ...given] = decoder.decode(result.stdout).trimEnd().split("\n")
    expect(folder).toBe(FOLDER)
    expect(given.toSorted()).toEqual(environment.toSorted())
  }
}

test(
  "both work in the folder they are started in, and hand it and the environment on",
  async () => {
    await withFindutils(
      async (session) => {
        const { filesystem } = session
        await filesystem.mkdirp(`${FOLDER}/sub`)
        await filesystem.writeFile(`${FOLDER}/sub/hit.txt`, "")
        await filesystem.writeFile(`${FOLDER}/roots`, "sub/hit.txt\0")
        await filesystem.writeFile(`${FOLDER}/items`, "sub\n")
        for (const env of ENVIRONMENTS) await usesItsFolder(session, env)
      },
      [child],
    )
  },
  HANG_CAP_MS,
)

test(
  "a command of xargs has its open files, and its end is told by the status",
  async () => {
    await withFindutils(
      async (session) => {
        const { filesystem } = session
        await filesystem.mkdirp(FOLDER)
        await filesystem.writeFile(`${FOLDER}/seven`, "descriptor 7\n")
        const xargs = (...command: readonly string[]): LaunchRequest => ({
          ...inFolder(["xargs", "-n1"].concat(command)),
          stdin: "7\n",
        })
        const seven: Redirect = { kind: RedirectKind.PIPE, fd: 7, path: `${FOLDER}/seven` }
        const read = await session.exec({ ...xargs("child", "copy"), redirects: [seven] })
        expectExecution(read, 0, "descriptor 7\n")

        const killed = await session.exec({
          ...xargs("child", "raise"),
          stdin: String(Signal.SIGTERM),
        })
        expectExecution(killed, 125, "", "xargs: child: terminated by signal 15\n")
        const broken = await session.exec(xargs("broken"))
        expectExit(broken.exit, 126)
        expect(decoder.decode(broken.stderr)).toStartWith("xargs: failed to run command")

        const running = session.spawn(xargs("child", "wait"))
        await running.waitForOutput("READY\n")
        await running.signal(Signal.SIGINT)
        expect(await running.exit).toMatchObject({ kind: "signaled", status: 128 + Signal.SIGINT })
      },
      [child],
    )
  },
  HANG_CAP_MS,
)

async function findsTypes(session: FamilyAcceptanceSession) {
  const find = async (...args: readonly string[]) => {
    const result = await session.exec(commandRequest(["find"].concat(args)))
    expectExit(result.exit, 0)
    expect(decoder.decode(result.stderr)).toBe("")
    return decoder.decode(result.stdout).split("\n").filter(Boolean).toSorted()
  }
  const { FIFO, SOCKET, LINK } = SpecialFile
  const names = ["-printf", "%f\\n"]
  expect(await find(TYPES, "-type", "p", ...names)).toEqual([FIFO])
  expect(await find(TYPES, "-type", "s", ...names)).toEqual([SOCKET])
  expect(await find(TYPES, "-type", "f", ...names)).toEqual(["file"])
  expect(await find(TYPES, "-type", "l", ...names)).toEqual([LINK])
  // The link leads to the FIFO.
  expect(await find(TYPES, "-xtype", "p", ...names)).toEqual([FIFO, LINK])
  expect(await find("-L", TYPES, "-type", "p", ...names)).toEqual([FIFO, LINK])
  expect(await find(TYPES, "-mindepth", "1", "-printf", "%y %Y %f\\n")).toEqual([
    "f f file",
    `l p ${LINK}`,
    `p p ${FIFO}`,
    `s s ${SOCKET}`,
  ])
  const devices = await find("/dev", "-maxdepth", "1", "-type", "c")
  expect(devices).toEqual(expect.arrayContaining(["/dev/null", "/dev/zero"]))
  // The top folder of every mount has inode 1, so only the device tells them apart.
  expect(await find("/", "-maxdepth", "1", "-samefile", "/tmp")).toEqual(["/tmp"])
}

test(
  "find tells special files and mounts apart",
  async () => {
    await withFindutils(
      async (session) => {
        await session.filesystem.mkdirp(TYPES)
        await session.filesystem.writeFile(`${TYPES}/file`, "")
        const make = await session.exec({
          ...commandRequest(["make-special-files"]),
          executable: SPECIAL_FILES_PROGRAM,
        })
        expectExecution(make, 0, "")
        await findsTypes(session)
      },
      [await specialFilesPackage(TYPES)],
    )
  },
  HANG_CAP_MS,
)
