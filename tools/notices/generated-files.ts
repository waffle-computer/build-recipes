import assert from "node:assert/strict"
import { basename } from "node:path"
import {
  COMMENT_STYLE,
  commentNotices,
  hasCommentSyntax,
  noticeComments,
  noticeParagraphs,
} from "./compiled-notices.ts"
import { assertNonEmptyString, assertPlainObject } from "../json-strict.ts"
import { parseTextByPath } from "./license-files.ts"

/**
 * Where the files a build writes before compiling them come from. Each key is an entry that
 * `sortTrace` names, and is in one of the two maps.
 */
export interface GeneratedFiles {
  /** Upstream files whose text ends up in each one: templates, tables and generators. */
  readonly from: Readonly<Record<string, readonly string[]>>
  /** The reason no upstream text does. */
  readonly written: Readonly<Record<string, string>>
}

export const NO_GENERATED_FILES: GeneratedFiles = { from: {}, written: {} }

function parseInputs(value: unknown, label: string): string[] {
  assert.ok(
    Array.isArray(value) && value.length > 0,
    `${label} needs the upstream files it is made from, or a reason under "written"`,
  )
  return value.map((path) => assertNonEmptyString(path, label))
}

export function parseGeneratedFiles(value: unknown, label: string): GeneratedFiles {
  const record = assertPlainObject(value, label, ["from", "written"])
  assert.ok(record.from !== null && typeof record.from === "object", `${label}.from`)
  return {
    from: Object.fromEntries(
      Object.entries(record.from).map(([name, inputs]) => [name, parseInputs(inputs, name)]),
    ),
    written: parseTextByPath(record.written, `${label}.written`),
  }
}

export function isGeneratedFile({ from, written }: GeneratedFiles, name: string): boolean {
  return Object.hasOwn(from, name) || Object.hasOwn(written, name)
}

export function generatorInputs({ from }: GeneratedFiles): string[] {
  return Array.from(new Set(Object.values(from).flat())).toSorted()
}

/** The template of `name.h` when the source has exactly one `name.h.in` or `name.in.h`. */
function templateOf(members: readonly string[], name: string): string[] {
  const file = basename(name)
  const templates = new Set([`${file}.in`, file.replace(/(\.[^.]+)$/, ".in$1")])
  const found = members.filter((path) => templates.has(basename(path)))
  return found.length === 1 ? found : []
}

/**
 * Keep what `previous` says about the files a build wrote. A new one without an obvious template
 * gets an empty list, which reading the record back rejects until someone fills it in.
 */
export function updateGeneratedFiles(
  previous: GeneratedFiles,
  names: readonly string[],
  members: readonly string[],
): GeneratedFiles {
  const written = names.filter((name) => Object.hasOwn(previous.written, name))
  const made = names.filter((name) => !Object.hasOwn(previous.written, name))
  return {
    from: Object.fromEntries(
      made.map((name) => [name, previous.from[name] ?? templateOf(members, name)]),
    ),
    written: Object.fromEntries(written.map((name) => [name, previous.written[name] ?? ""])),
  }
}

const BASH_BUILTIN_HEADER_END = /^\$PRODUCES /m
/** Frames a notice in ncurses' tables, where a long manual follows it in the same comment. */
const HASH_RULE = /^#{20,}$/m

/** Scripts whose notices may be framed the same way. */
const SHELL_OR_AWK = /\.(awk|sh)(\.in)?$/

/** Bash's `.def` files open with plain text, then mix directives and C. */
function bashBuiltinNotices(text: string, headerEnd: number): string[] {
  const header = noticeParagraphs(text.slice(0, headerEnd))
  return header.concat(commentNotices(COMMENT_STYLE.C, text.slice(headerEnd)))
}

/**
 * Text in a generator input that carries a copyright line or license terms. Scripts, tables and
 * templates have many names, so one with an unknown extension is read by how it opens.
 */
export function generatorInputNotices(path: string, text: string): string[] {
  const headerEnd = path.endsWith(".def") ? text.search(BASH_BUILTIN_HEADER_END) : -1
  if (headerEnd >= 0) return bashBuiltinNotices(text, headerEnd)
  if (hasCommentSyntax(path) && !SHELL_OR_AWK.test(path)) return noticeComments(path, text)
  if (text.startsWith("/*")) return commentNotices(COMMENT_STYLE.C, text)
  assert.ok(text.startsWith("#") || path.endsWith(".jq"), `No comment syntax is known for ${path}`)
  return text.split(HASH_RULE).flatMap((part) => commentNotices(COMMENT_STYLE.HASH, part))
}
