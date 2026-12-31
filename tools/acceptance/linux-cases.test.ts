import { afterAll, expect, test } from "bun:test"
import { createRuntime } from "@waffle-os/runtime"
import { FAMILY } from "../release-schema.ts"
import {
  CASE_FOLDER,
  FIXTURE_TIME_SECONDS,
  linuxAcceptance,
  type LinuxCase,
  type LinuxRecording,
  type RecordedCase,
} from "./linux-cases.ts"
import type { FamilyAcceptanceSession } from "./session.ts"

const SOURCE = "a".repeat(64)
const STATUS = 3
const runtime = createRuntime()
afterAll(() => runtime.dispose())

/** Stands in for a program, so that this test compiles none: it copies its input to a new file, and says so. */
const session: FamilyAcceptanceSession = {
  runtime,
  filesystem: runtime.filesystem,
  packages: [],
  spawn: () => {
    throw new Error("Not used")
  },
  exec: async ({ stdin }) => {
    await runtime.filesystem.writeFile(`${CASE_FOLDER}/new`, stdin as string)
    return {
      exit: { kind: "exited", code: STATUS, status: STATUS << 8 },
      stdout: new Uint8Array([0xff, 0x0a]),
      stderr: new TextEncoder().encode("copied\n"),
    }
  },
}

/** Longer than the page API reads without being asked for more. */
const LONG = "x".repeat(2 ** 20 + 1)

const cases: LinuxCase[] = [
  {
    name: "copy",
    files: {
      "folder/long": LONG,
      link: { link: "folder/long" },
      script: { text: "true\n", mode: 0o750 },
    },
    run: [{ argv: ["copy", "-"], stdin: "text\n" }],
  },
]

const recorded: RecordedCase = {
  name: "copy",
  run: [{ argv: ["copy", "-"], status: STATUS, stdout: "\u00ff\n", stderr: "copied\n" }],
  files: {
    folder: "folder",
    "folder/long": `file 644 time ${FIXTURE_TIME_SECONDS} "${LONG.length} bytes, sha256 ${new Bun.CryptoHasher("sha256").update(LONG).digest("hex")}"`,
    link: "link folder/long",
    new: 'file 644 "text\\n"',
    script: `file 750 time ${FIXTURE_TIME_SECONDS} "true\\n"`,
  },
}

const replay = (recording: LinuxRecording, source = SOURCE) =>
  linuxAcceptance(FAMILY.GREP, cases, recording, source).run(session)

const withRun = (change: object): RecordedCase => ({
  ...recorded,
  run: [{ ...recorded.run[0]!, ...change }],
})
const withFiles = (change: Record<string, string>): RecordedCase => ({
  ...recorded,
  files: { ...recorded.files, ...change },
})
const withoutNew = Object.fromEntries(
  Object.entries(recorded.files).filter(([name]) => name !== "new"),
)

test("a right recording passes", async () => {
  await replay({ source: SOURCE, cases: [recorded] })
})

test.each<[string, RecordedCase]>([
  ["output", withRun({ stdout: "\u00fe\n" })],
  ["error text", withRun({ stderr: "copied" })],
  ["status", withRun({ status: 0 })],
  ["content", withFiles({ new: 'file 644 "test\\n"' })],
  [
    "long content",
    withFiles({ "folder/long": recorded.files["folder/long"]!.replace(`${LONG.length}`, "4999") }),
  ],
  ["rights", withFiles({ script: recorded.files.script!.replace("750", "755") })],
  ["time", withFiles({ script: recorded.files.script!.replace(/time \d+/, "time 1") })],
  ["missing time", withFiles({ new: 'file 644 time 1 "text\\n"' })],
  ["link", withFiles({ link: "link folder" })],
  ["file too many", { ...recorded, files: withoutNew }],
  ["missing file", withFiles({ other: "folder" })],
])("a recording with another %s fails", async (_name, wrong) => {
  await expect(replay({ source: SOURCE, cases: [wrong] })).rejects.toThrow(
    "1 cases differ from Linux",
  )
})

test("a recording of another source or of other cases is refused", async () => {
  await expect(replay({ source: SOURCE, cases: [recorded] }, "b".repeat(64))).rejects.toThrow(
    "pinned source",
  )
  await expect(replay({ source: SOURCE, cases: [withRun({ argv: ["copy"] })] })).rejects.toThrow(
    "changed cases",
  )
  await expect(replay({ source: SOURCE, cases: [] })).rejects.toThrow("changed cases")
})
