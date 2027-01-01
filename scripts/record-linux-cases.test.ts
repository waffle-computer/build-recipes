import { afterAll, beforeAll, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createRuntime, type Runtime } from "@waffle-os/runtime"
import {
  CASE_FOLDER,
  linuxAcceptance,
  type Fixture,
  type LinuxCase,
  type LinuxRecording,
} from "../tools/acceptance/linux-cases.ts"
import type { FamilyAcceptanceSession } from "../tools/acceptance/session.ts"
import { FAMILY } from "../tools/release-schema.ts"
import {
  cases,
  FIFO,
  FIXTURE_TIMES,
  FOLDERS,
  FUTURE_SECONDS,
  HARD_LINKS,
  LONG,
  LONG_OUTPUT_BYTES,
  NAMED,
  NAMES,
  NOT_UTF8,
  STDIN,
  TIMES,
} from "./record-linux-cases.fixture.ts"

const SOURCE = "a".repeat(64)
const RECORDER_TIMEOUT_MS = 60_000
const scratch = mkdtempSync(join(tmpdir(), "record-linux-cases-test-"))
const runtime = createRuntime()
const { filesystem } = runtime
type Files = Awaited<ReturnType<Runtime["filesystem"]["root"]>>
let files: Files
let recording: LinuxRecording

beforeAll(async () => {
  files = await filesystem.root("/")
  const output = join(scratch, "recording.json")
  const { status, stderr } = spawnSync(
    process.execPath,
    [
      join(import.meta.dir, "record-linux-cases.ts"),
      join(import.meta.dir, "record-linux-cases.fixture.ts"),
      output,
      SOURCE,
      "sh=/bin/sh",
      "named-shell=/bin/sh",
    ],
    { encoding: "utf8", timeout: RECORDER_TIMEOUT_MS },
  )
  expect(stderr).toBe("")
  expect(status).toBe(0)
  recording = JSON.parse(readFileSync(output, "utf8"))
}, 2 * RECORDER_TIMEOUT_MS)

afterAll(async () => {
  await files.close()
  await runtime.dispose()
  rmSync(scratch, { recursive: true })
})

const at = (name: string) => `${CASE_FOLDER}/${name}`
const bytesAt = (name: Iterable<number>) =>
  Uint8Array.from([...new TextEncoder().encode(at("")), ...name])
const setTime = (name: string, seconds: number) =>
  files.setTimes(at(name), { mtimeNs: BigInt(seconds * 1000) * 1_000_000n }, { follow: false })

/** What each script does, done on Waffle's file system without a shell. It gives the output. */
const actions: Readonly<Record<string, () => Promise<string | void>>> = {
  [STDIN]: async () => "first",
  // The page API makes no FIFO, so `withFifo` says that this file is one.
  [FIFO]: () => filesystem.writeFile(at("pipe"), ""),
  [HARD_LINKS]: async () => {
    await filesystem.writeFile(at("a"), "data")
    await files.link(at("a"), at("b"))
    await files.chmod(at("a"), 0o200)
  },
  [TIMES]: async () => {
    await filesystem.writeFile(at("new"), "")
    await filesystem.writeFile(at("later"), "")
    await setTime("later", FUTURE_SECONDS + 0.75)
    await files.symlink("absent", at("pointer"))
    await setTime("pointer", FUTURE_SECONDS)
  },
  [NAMES]: () => filesystem.writeFile(at("__proto__"), "data"),
  [FOLDERS]: async () => {
    await files.mkdir(at("private"), { mode: 0o700 })
    await files.mkdir(at("closed"), { mode: 0 })
  },
  [FIXTURE_TIMES]: async () => {
    const lines: string[] = []
    for (const name of [".", "d", "d/sub", "d/sub/file", "link"])
      lines.push(
        `${name} ${(await files.stat(at(name), { follow: false })).mtimeNs / 1_000_000_000n}\n`,
      )
    return lines.join("")
  },
  [LONG]: async () => "x".repeat(LONG_OUTPUT_BYTES),
  [NAMED]: async () => "found",
}

async function copyInstead() {
  await files.unlink(at("b"))
  await filesystem.writeFile(at("b"), "data")
  await files.chmod(at("b"), 0o200)
}

async function linkToTime() {
  await files.unlink(at("pointer"))
  await files.symlink(`time ${FUTURE_SECONDS}000000000 absent`, at("pointer"))
}

/** What a wrong Waffle would do after the script. The replay has to find each. */
const faults: readonly (readonly [name: string, what: string, wrong: () => Promise<unknown>])[] = [
  [FIFO, "a file instead of a FIFO", async () => (pipeKind = "file")],
  [HARD_LINKS, "a file that its owner may read", () => files.chmod(at("a"), 0o600)],
  [HARD_LINKS, "two files with the same content", copyInstead],
  [TIMES, "another fraction of a second", () => setTime("later", FUTURE_SECONDS + 0.25)],
  [TIMES, "a link of the run whose target reads like a time", linkToTime],
  [TIMES, "another time of a symbolic link", () => setTime("pointer", FUTURE_SECONDS + 1)],
  [TIMES, "a time from before the run", () => setTime("new", 1)],
  [NAMES, "no file __proto__", () => files.unlink(at("__proto__"))],
  [NAMES, "a name without its first character", () => files.rename(at("\u{feff}note"), at("note"))],
  [NAMES, "another byte in a name", () => files.rename(bytesAt(NOT_UTF8), bytesAt([0x6e, 0xfe]))],
  [FIXTURE_TIMES, "a folder with another time", () => setTime("d", 1)],
  [FIXTURE_TIMES, "a link with another time", () => setTime("link", 1)],
  [FOLDERS, "a folder for everybody", () => files.chmod(at("private"), 0o755)],
]

let pipeKind: "fifo" | "file" = "fifo"
const isPipe = (path: string | Uint8Array) => Buffer.from(path).toString() === at("pipe")

/** One case, with the real file system and `answer` in the place of the shell. */
async function replay(item: LinuxCase, answer: () => Promise<string | void>) {
  const root: Files = {
    ...files,
    close: async () => {},
    stat: async (path, options) => {
      const found = await files.stat(path, options)
      return isPipe(path) ? { ...found, kind: pipeKind } : found
    },
    readFile: async (path, options) => {
      if (isPipe(path) && pipeKind === "fifo") throw new Error("Opening a FIFO waits")
      return files.readFile(path, options)
    },
  }
  const session: FamilyAcceptanceSession = {
    runtime: { ...runtime, filesystem: { ...filesystem, root: async () => root } } as Runtime,
    filesystem,
    packages: [],
    spawn: () => {
      throw new Error("Not used")
    },
    exec: async () => ({
      exit: { kind: "exited", code: 0, status: 0 },
      stdout: new TextEncoder().encode((await answer()) ?? ""),
      stderr: new Uint8Array(),
    }),
  }
  const recorded = recording.cases.filter(({ name }) => name === item.name)
  await linuxAcceptance(FAMILY.GREP, [item], { ...recording, cases: recorded }, SOURCE).run(session)
}

const named = (name: string) => cases.find((item) => item.name === name)!

test.each(cases.map((item) => [item.name, item] as const))("%s: the replay passes", (name, item) =>
  replay(item, actions[name]!),
)

test.each(faults)("%s: %s fails", async (name, _what, wrong) => {
  const answer = async () => {
    const output = await actions[name]!()
    await wrong()
    return output
  }
  try {
    await expect(replay(named(name), answer)).rejects.toThrow("1 cases differ from Linux")
  } finally {
    pipeKind = "fifo"
  }
})

test("a program that prints the summary of a long output fails", async () => {
  const hash = new Bun.CryptoHasher("sha256").update("x".repeat(LONG_OUTPUT_BYTES)).digest("hex")
  const summary = `${LONG_OUTPUT_BYTES} bytes, sha256 ${hash}`
  for (const text of [summary, `\u2026${summary}`])
    await expect(replay(named(LONG), async () => text)).rejects.toThrow("1 cases differ")
})

const [command] = named(STDIN).run
const changed: readonly (readonly [string, LinuxCase])[] = [
  ["input", { ...named(STDIN), run: [{ ...command!, stdin: "second" }] }],
  ["environment", { ...named(STDIN), run: [{ ...command!, env: { LC_ALL: "C.UTF-8" } }] }],
  ["argument", { ...named(STDIN), run: [{ ...command!, argv: ["sh", "-c", "cat -"] }] }],
  ["file", { ...named(STDIN), files: { note: "" } }],
  ["content", { ...named(NAMES), files: withNote("other") }],
  ["mode", { ...named(NAMES), files: withNote({ text: "marked", mode: 0o600 }) }],
  ["link target", { ...named(NAMES), files: withNote("marked", "elsewhere") }],
]

function withNote(note: Fixture, link: string | Uint8Array = NOT_UTF8) {
  return [
    ["\u{feff}note", note],
    [NOT_UTF8, "bytes"],
    ["link", { link }],
  ] as const
}

test("only a changed case has another definition", async () => {
  const same = { ...named(NAMES), files: withNote("marked") }
  await replay(same, actions[NAMES]!)
})

test.each(changed)("a case with another %s is refused before anything runs", async (_, item) => {
  let isRun = false
  const answer = async () => void (isRun = true)
  await expect(replay(item, answer)).rejects.toThrow("Record the changed cases again")
  expect(isRun).toBe(false)
})

test.each<[string, LinuxCase["files"]]>([
  [
    "the same path twice",
    [
      ["foo", { link: "bar" }],
      ["foo", "new"],
    ],
  ],
  [
    "the same path in other words",
    [
      ["foo", "old"],
      ["./foo", "new"],
    ],
  ],
  ["a path below a file", { foo: "old", "foo/bar": "new" }],
  ["a path below a link", { "foo/bar": "new", foo: { link: "." } }],
])("%s is refused before anything is written", async (_, wrong) => {
  await filesystem.remove(CASE_FOLDER)
  const answer = () => Promise.reject(new Error("It ran"))
  await expect(replay({ ...named(STDIN), files: wrong }, answer)).rejects.toThrow(
    /same place|plain/,
  )
  await expect(files.stat(CASE_FOLDER)).rejects.toThrow()
})
