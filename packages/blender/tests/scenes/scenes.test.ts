import assert from "node:assert/strict"
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { afterEach, beforeEach, test } from "bun:test"
import { sha256Hex } from "../../../../tools/runtime-bootstrap.ts"
import { checkSceneMatrix } from "./check-scenes.ts"

const HERE = import.meta.dirname
const HARNESS = [
  "run-scenes.py",
  "launch-blender.py",
  "browser-daemon.ts",
  "wink-log.ts",
  "test-inputs.json",
]
const RTX_LIST = "native-images/nvidia-ampere.json"
const M1_LIST = "native-images/apple-metal-3.json"
const GUEST = sha256Hex(Buffer.from("a Blender build"))
const RESOURCES = sha256Hex(Buffer.from("the installed files of Blender"))
const WAFFLE_OS = sha256Hex(Buffer.from("a Waffle OS build"))
const BROWSER = "161.0.8219.4"
const OIIOTOOL = "3.1.12.1"

let root: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "scenes-test-"))
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

function write(path: string, text: string) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, text)
}

const hashFile = (path: string) => sha256Hex(readFileSync(path))

/** One finished folder per category, as run-scenes.py leaves them. */
function writeCleanSet(gpu = "nvidia/ampere", list = RTX_LIST, prefix = ""): string[] {
  const { images } = JSON.parse(readFileSync(join(HERE, list), "utf8")) as {
    images: Record<string, unknown>
  }
  const harness = HARNESS.concat(list).map((path) => [path, hashFile(join(HERE, path))])
  return Object.keys(images).map((category) => {
    const directory = join(root, `${prefix}${category}`)
    const files = ["summary.json", "telemetry.jsonl", `opengl/${category}/scene.png`]
    for (const file of files) write(join(directory, file), `${category} ${file}`)
    const record = {
      category,
      gpu,
      browserVersion: BROWSER,
      guestSha256: GUEST,
      resourcesSha256: RESOURCES,
      waffleOsSha256: WAFFLE_OS,
      oiiotoolVersion: OIIOTOOL,
      harness: Object.fromEntries(harness),
      results: Object.fromEntries(files.map((file) => [file, hashFile(join(directory, file))])),
    }
    write(join(directory, "complete.json"), JSON.stringify(record))
    return directory
  })
}

function editRecord(directory: string, before: string, after: string): string {
  const path = join(directory, "complete.json")
  const text = readFileSync(path, "utf8")
  assert.ok(text.includes(before))
  writeFileSync(path, text.replace(before, after))
  return directory
}

const writeM1Set = () => writeCleanSet("apple/metal-3", M1_LIST, "m1-")

const OTHER_HASH = sha256Hex(Buffer.from("something else"))

/** Each case spoils the shadow folder of a clean set. It may add folders. */
const BAD_FOLDERS: Record<string, [(shadow: string) => unknown, RegExp]> = {
  "an interrupted run": [
    (shadow) => rmSync(join(shadow, "complete.json")),
    /^interrupted: no complete\.json$/,
  ],
  "a frame from another run": [
    (shadow) => write(join(shadow, "opengl/shadow/other.png"), "other"),
    /^opengl\/shadow\/other\.png is not in the record$/,
  ],
  "an old summary next to a new record": [
    (shadow) => write(join(shadow, "summary.json"), "an earlier run"),
    /^summary\.json does not match the record$/,
  ],
  "a frame that was not copied": [
    (shadow) => rmSync(join(shadow, "opengl/shadow/scene.png")),
    /^opengl\/shadow\/scene\.png is missing$/,
  ],
  "another script": [
    (shadow) => editRecord(shadow, hashFile(join(HERE, "run-scenes.py")), OTHER_HASH),
    /^run-scenes\.py does not match the record$/,
  ],
  "another list of native images": [
    (shadow) => editRecord(shadow, hashFile(join(HERE, RTX_LIST)), OTHER_HASH),
    /^native-images\/nvidia-ampere\.json does not match the record$/,
  ],
  "another build of Blender": [
    (shadow) => editRecord(shadow, GUEST, OTHER_HASH),
    /^guestSha256 differs between the folders$/,
  ],
  "other installed files": [
    (shadow) => editRecord(shadow, RESOURCES, OTHER_HASH),
    /^resourcesSha256 differs between the folders$/,
  ],
  "other test inputs": [
    (shadow) => editRecord(shadow, hashFile(join(HERE, "test-inputs.json")), OTHER_HASH),
    /^test-inputs\.json does not match the record$/,
  ],
  "a damaged record next to a complete set": [
    (shadow) => {
      cpSync(shadow, `${shadow}-again`, { recursive: true })
      const record = join(`${shadow}-again`, "complete.json")
      writeFileSync(record, readFileSync(record, "utf8").slice(0, 120))
      return [`${shadow}-again`]
    },
    /shadow-again is rejected$/,
  ],
  "a record that cannot be opened": [
    (shadow) => {
      cpSync(shadow, `${shadow}-again`, { recursive: true })
      rmSync(join(`${shadow}-again`, "complete.json"))
      symlinkSync("complete.json", join(`${shadow}-again`, "complete.json"))
      return [`${shadow}-again`]
    },
    /shadow-again is rejected$/,
  ],
  "a folder that cannot be read": [
    (shadow) => [`${shadow}-elsewhere`],
    /shadow-elsewhere is rejected$/,
  ],
  "another build of Waffle OS": [
    (shadow) => editRecord(shadow, WAFFLE_OS, OTHER_HASH),
    /^waffleOsSha256 differs between the folders$/,
  ],
  "another version of the comparison tool": [
    (shadow) => editRecord(shadow, OIIOTOOL, "3.1.13.0"),
    /^oiiotoolVersion differs between the folders$/,
  ],
  "another browser on the same GPU": [
    (shadow) => editRecord(shadow, BROWSER, "162.0.0.0"),
    /^browserVersion differs between the folders on nvidia\/ampere$/,
  ],
  "another build of Blender on the other GPU": [
    () => writeM1Set().map((folder) => editRecord(folder, GUEST, OTHER_HASH)),
    /^guestSha256 differs between the folders$/,
  ],
  "another build of Waffle OS on the other GPU": [
    () => writeM1Set().map((folder) => editRecord(folder, WAFFLE_OS, OTHER_HASH)),
    /^waffleOsSha256 differs between the folders$/,
  ],
  "two finished folders for a category": [
    (shadow) => {
      cpSync(shadow, `${shadow}-again`, { recursive: true })
      return [`${shadow}-again`]
    },
    /^more than one finished folder for shadow on nvidia\/ampere$/,
  ],
}

for (const [name, [spoil, reason]] of Object.entries(BAD_FOLDERS)) {
  test(`the folder check refuses ${name}`, () => {
    const clean = writeCleanSet()
    const spoiled = spoil(join(root, "shadow"))
    const added = Array.isArray(spoiled) ? (spoiled as string[]) : []
    const { folders, problems } = checkSceneMatrix(clean.concat(added))
    assert.equal(folders.length, clean.length + added.length, "every folder is reported")
    assert.notEqual(problems.length, 0)
    const reasons = folders.flatMap((folder) => folder.problems).concat(problems)
    assert.ok(
      reasons.some((text) => reason.test(text)),
      reasons.join("\n"),
    )
  })
}

test("the folder check accepts another browser on the other GPU", () => {
  const m1 = writeM1Set().map((folder) => editRecord(folder, BROWSER, "162.0.0.0"))
  assert.deepEqual(checkSceneMatrix(writeCleanSet().concat(m1)).problems, [])
})

test("the folder check refuses a set without one category", () => {
  const directories = writeCleanSet().filter((directory) => !directory.endsWith("/shadow"))
  const { problems } = checkSceneMatrix(directories)
  assert.deepEqual(problems, ["no accepted folder for shadow on nvidia/ampere"])
})

test("the folder check accepts 27 clean folders and reports an interrupted one", () => {
  const directories = writeCleanSet()
  assert.equal(directories.length, 27)
  const interrupted = join(root, "shadow-interrupted")
  mkdirSync(interrupted)
  const { folders, problems } = checkSceneMatrix(directories.concat(interrupted))
  assert.deepEqual(problems, [])
  const rejected = folders.filter((folder) => folder.problems.length > 0)
  assert.deepEqual(
    rejected.map(({ directory }) => directory),
    [interrupted],
  )
})
