import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import type { UnmodifiedCase } from "../../fixtures/unmodified-cases.ts"

export const observationsPath = resolve(import.meta.dirname, "../../fixtures/unmodified.json")
/** Stands for the folder of a case in every recorded text. */
export const CASE_FOLDER = "/case"
/** A longer text is recorded as its length and hash. */
const LONGEST_TEXT = 1000

/** What a path is, such as `file 644 1 "text"`, or null when it is gone. */
export type Tree = Readonly<Record<string, string | null>>

export interface Observation {
  readonly status: number
  readonly stdout: string
  readonly stderr: string
  /** Only the paths that the command changed. */
  readonly changed: Tree
}

export interface RecordedCase {
  readonly argv: UnmodifiedCase["argv"]
  readonly uutils: Observation
  /** Only where GNU answers differently. */
  readonly gnu?: Observation
}

export interface Recording {
  readonly revision: string
  readonly gnu: string
  readonly cases: readonly RecordedCase[]
}

/** Every byte is one character, so the text keeps bytes that are no UTF-8. */
export function bytesText(bytes: Uint8Array): string {
  if (bytes.length <= LONGEST_TEXT) return Buffer.from(bytes).toString("latin1")
  return `${bytes.length} bytes, sha256 ${createHash("sha256").update(bytes).digest("hex")}`
}

const octal = (mode: number) => (mode & 0o7777).toString(8)
export const describeDirectory = (mode: number) => `directory ${octal(mode)}`
export const describeLink = (target: string) => `link ${target}`

/** The bytes of a file that its owner can't read stay out. */
export function describeFile(mode: number, links: number, bytes: Uint8Array | undefined): string {
  const text = bytes ? JSON.stringify(bytesText(bytes)) : "unreadable"
  return `file ${octal(mode)} ${links} ${text}`
}

export const isReadable = (mode: number) => (mode & 0o400) !== 0

export function changedPaths(before: Tree, after: Tree): Tree {
  const paths = Object.keys(before).concat(Object.keys(after).filter((path) => !(path in before)))
  const changed = paths.filter((path) => before[path] !== after[path])
  return Object.fromEntries(changed.toSorted().map((path) => [path, after[path] ?? null]))
}

export function readRecording(): Recording {
  return JSON.parse(readFileSync(observationsPath, "utf8")) as Recording
}
