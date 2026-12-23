/**
 * Decides whether the output folders of run-scenes.py form one complete set of results.
 *
 *   bun check-scenes.ts FOLDER...
 */
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import {
  assertLowerHex64,
  assertNonEmptyString,
  assertPlainObject,
  parseStrictJson,
} from "../../../../tools/json-strict.ts"
import { sha256Hex } from "../../../../tools/runtime-bootstrap.ts"

const RECORD = "complete.json"
const RECORD_KEYS = [
  "category",
  "gpu",
  "browserVersion",
  "guestSha256",
  "resourcesSha256",
  "waffleOsSha256",
  "oiiotoolVersion",
  "harness",
  "results",
] as const
const HARNESS = [
  "run-scenes.py",
  "launch-blender.py",
  "browser-daemon.ts",
  "wink-log.ts",
  "test-inputs.json",
]
const RESULT_FILES = ["summary.json", "telemetry.jsonl"]
const FRAMES = new Bun.Glob("opengl/*/*.png")

type Hashes = Readonly<Record<string, string>>

/** What run-scenes.py writes when a category has finished. */
export interface CompletionRecord {
  readonly category: string
  /** Vendor and architecture, such as nvidia/ampere. */
  readonly gpu: string
  readonly browserVersion: string
  readonly guestSha256: string
  /** The files Blender installs next to its program, and its receipt. */
  readonly resourcesSha256: string
  /** The built Waffle OS files that were served. */
  readonly waffleOsSha256: string
  /** The tool that compared the frames. */
  readonly oiiotoolVersion: string
  /** The scripts, the pinned test inputs and the native images, by path next to this file. */
  readonly harness: Hashes
  /** Every result file, by path in the folder. */
  readonly results: Hashes
}

export interface CheckedFolder {
  readonly directory: string
  /** Null if the run was interrupted or the record is unreadable. */
  readonly record: CompletionRecord | null
  readonly interrupted: boolean
  /** Why the folder is rejected. Empty if it is accepted. */
  readonly problems: readonly string[]
}

export interface CheckedMatrix {
  /** Every folder given, in the same order. */
  readonly folders: readonly CheckedFolder[]
  /** Why the folders do not form a set. Empty if they do. */
  readonly problems: readonly string[]
}

/** The SHA-256 of desktop Blender's image for each scene it renders, by category. */
export type NativeImages = Readonly<Record<string, Hashes>>

const listName = (gpu: string) => `native-images/${gpu.replace("/", "-")}.json`

function parseHashes(value: unknown, label: string): Hashes {
  const hashes = assertPlainObject(value, label, Object.keys(Object(value)))
  return Object.fromEntries(
    Object.entries(hashes).map(([path, hash]) => [path, assertLowerHex64(hash, path)]),
  )
}

function readRecord(directory: string): CompletionRecord {
  const text = readFileSync(join(directory, RECORD), "utf8")
  const record = assertPlainObject(parseStrictJson(text), RECORD, RECORD_KEYS)
  return {
    category: assertNonEmptyString(record.category, "category"),
    gpu: assertNonEmptyString(record.gpu, "gpu"),
    browserVersion: assertNonEmptyString(record.browserVersion, "browserVersion"),
    guestSha256: assertLowerHex64(record.guestSha256, "guestSha256"),
    resourcesSha256: assertLowerHex64(record.resourcesSha256, "resourcesSha256"),
    waffleOsSha256: assertLowerHex64(record.waffleOsSha256, "waffleOsSha256"),
    oiiotoolVersion: assertNonEmptyString(record.oiiotoolVersion, "oiiotoolVersion"),
    harness: parseHashes(record.harness, "harness"),
    results: parseHashes(record.results, "results"),
  }
}

function hashFiles(directory: string, paths: readonly string[]): Hashes {
  const present = paths.filter((path) => existsSync(join(directory, path)))
  return Object.fromEntries(
    present.map((path) => [path, sha256Hex(readFileSync(join(directory, path)))]),
  )
}

function compareHashes(recorded: Hashes, actual: Hashes): string[] {
  const paths = new Set(Object.keys(recorded).concat(Object.keys(actual)))
  return Array.from(paths).flatMap((path) => {
    if (recorded[path] === actual[path]) return []
    if (!actual[path]) return [`${path} is missing`]
    if (!recorded[path]) return [`${path} is not in the record`]
    return [`${path} does not match the record`]
  })
}

function checkFolder(directory: string): CheckedFolder {
  try {
    if (!readdirSync(directory).includes(RECORD)) {
      const problems = [`interrupted: no ${RECORD}`]
      return { directory, record: null, interrupted: true, problems }
    }
    const record = readRecord(directory)
    const harness = hashFiles(import.meta.dirname, HARNESS.concat(listName(record.gpu)))
    const frames = Array.from(FRAMES.scanSync(directory))
    const results = hashFiles(directory, RESULT_FILES.concat(frames))
    const problems = compareHashes(record.harness, harness).concat(
      compareHashes(record.results, results),
    )
    return { directory, record, interrupted: false, problems }
  } catch (error) {
    const problems = [`unreadable ${RECORD}: ${String(error)}`]
    return { directory, record: null, interrupted: false, problems }
  }
}

export function readNativeImages(gpu: string): NativeImages {
  const list = JSON.parse(readFileSync(join(import.meta.dirname, listName(gpu)), "utf8")) as {
    readonly images: NativeImages
  }
  return list.images
}

function findDuplicates(finished: readonly CompletionRecord[]): string[] {
  const names = finished.map(({ gpu, category }) => `${category} on ${gpu}`)
  const repeated = new Set(names.filter((name, index) => names.indexOf(name) !== index))
  return Array.from(repeated, (name) => `more than one finished folder for ${name}`)
}

function findMissing(accepted: readonly CompletionRecord[]): string[] {
  const gpus = Array.from(new Set(accepted.map(({ gpu }) => gpu)))
  return gpus.flatMap((gpu) => {
    const present = accepted.filter((record) => record.gpu === gpu).map(({ category }) => category)
    const missing = Object.keys(readNativeImages(gpu)).filter(
      (category) => !present.includes(category),
    )
    return missing.map((category) => `no accepted folder for ${category} on ${gpu}`)
  })
}

/** All folders share the builds and `oiiotool`, and those of one GPU also share the browser. */
function findDifferences(finished: readonly CompletionRecord[]): string[] {
  const shared = (["guestSha256", "resourcesSha256", "waffleOsSha256", "oiiotoolVersion"] as const)
    .filter((field) => new Set(finished.map((record) => record[field])).size > 1)
    .map((field) => `${field} differs between the folders`)
  const browsers = Map.groupBy(finished, ({ gpu }) => gpu)
    .entries()
    .filter(([, records]) => new Set(records.map((record) => record.browserVersion)).size > 1)
    .map(([gpu]) => `browserVersion differs between the folders on ${gpu}`)
  return shared.concat(Array.from(browsers))
}

export function checkSceneMatrix(directories: readonly string[]): CheckedMatrix {
  const folders = directories.map(checkFolder)
  const finished = folders.flatMap(({ record }) => record ?? [])
  const accepted = folders
    .filter(({ problems }) => problems.length === 0)
    .flatMap(({ record }) => record ?? [])
  const rejected = folders.filter((folder) => !folder.interrupted && folder.problems.length > 0)
  const problems = findDuplicates(finished).concat(
    rejected.map(({ directory }) => `${directory} is rejected`),
    findDifferences(finished),
    findMissing(accepted),
  )
  if (accepted.length === 0) problems.push("no accepted folder")
  return { folders, problems }
}

if (import.meta.main) {
  const { folders, problems } = checkSceneMatrix(process.argv.slice(2))
  for (const folder of folders) {
    console.log(`${folder.directory}: ${folder.problems.join("; ") || "accepted"}`)
  }
  for (const problem of problems) console.error(problem)
  process.exitCode = problems.length === 0 ? 0 : 1
}
