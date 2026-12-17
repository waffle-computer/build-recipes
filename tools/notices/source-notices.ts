import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import {
  assertLowerHex64,
  assertNonEmptyString,
  assertPlainObject,
  assertPositiveSafeInt,
} from "../json-strict.ts"

/** First and last line, counted from 1 and both included. */
export type LineRange = readonly [first: number, last: number]

/** A license or notice text inside an upstream source tree, pinned by digest. */
export interface SourceNotice {
  /** Path inside the extracted upstream source. */
  readonly path: string
  readonly sha256: string
  /** Set when the notice is a comment inside a source file. The digest covers only these lines. */
  readonly lines?: LineRange
}

/** One `## heading` block of a third-party notices file. */
export interface NoticeSection {
  readonly heading: string
  readonly body: string
}

export function parseLineRange(value: unknown, label: string): LineRange {
  assert.ok(Array.isArray(value) && value.length === 2, `${label} must be [first, last]`)
  const first = assertPositiveSafeInt(value[0], `${label}[0]`)
  const last = assertPositiveSafeInt(value[1], `${label}[1]`)
  assert.ok(first <= last, `${label} ends before it starts`)
  return [first, last]
}

export function parseSourceNotices(value: unknown, label: string): SourceNotice[] {
  assert.ok(Array.isArray(value), `${label} must be an array`)
  assert.ok(value.length > 0, `${label} is empty`)
  return value.map((entry, index) => {
    const at = `${label}[${index}]`
    const record = assertPlainObject(entry, at, ["path", "sha256", "lines"])
    const notice = {
      path: assertNonEmptyString(record.path, `${at}.path`),
      sha256: assertLowerHex64(record.sha256, `${at}.sha256`),
    }
    if (record.lines === undefined) return notice
    return { ...notice, lines: parseLineRange(record.lines, `${at}.lines`) }
  })
}

/** The bytes of an upstream file that make up the notice: its pinned lines, or all of it. */
export function noticeBytes(file: Buffer, notice: SourceNotice): Buffer {
  if (notice.lines === undefined) return file
  const [first, last] = notice.lines
  // latin1 maps every byte to one character, so files that are not UTF-8 survive the split.
  // Each entry keeps its newline; a file's last line may have none.
  const lines = file.toString("latin1").match(/[^\n]*\n|[^\n]+$/g) ?? []
  assert.ok(last <= lines.length, `${notice.path} has no line ${last}`)
  return Buffer.from(lines.slice(first - 1, last).join(""), "latin1")
}

/** The notice's bytes, checked against its pinned digest. */
export function verifiedNoticeBytes(file: Buffer, notice: SourceNotice, label: string): Buffer {
  const bytes = noticeBytes(file, notice)
  assert.equal(
    createHash("sha256").update(bytes).digest("hex"),
    notice.sha256,
    `${label} notice differs from its pin: ${notice.path}`,
  )
  return bytes
}

/** Notice blocks read from an extracted source tree, each checked against its pin. */
export function sourceNoticeSections(
  label: string,
  root: string,
  notices: readonly SourceNotice[],
): NoticeSection[] {
  return notices.map((notice) => {
    const bytes = verifiedNoticeBytes(readFileSync(resolve(root, notice.path)), notice, label)
    return { heading: `${label} / ${notice.path}`, body: bytes.toString("utf8") }
  })
}

export function formatNoticeSections(sections: readonly NoticeSection[]): string {
  return sections.map(({ heading, body }) => `## ${heading}\n\n${body}\n`).join("\n")
}
