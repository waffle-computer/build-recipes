import assert from "node:assert/strict"
import {
  COMMENT_STYLE,
  commentNotices,
  commentStyle,
  fileNotices,
  isNotice,
  noticeComments,
  noticeParagraphs,
  sourceExtension,
  type CommentStyle,
  type FileNotice,
} from "./compiled-notices.ts"

/** Reasons, by path, why a notice in a build input outside its comments does not ship. */
export type UnshippedNotices = Readonly<Record<string, string>>

/** Frames a notice in ncurses' tables, where a long manual follows it in the same comment. */
const HASH_RULE = /^#{20,}$/m
const BASH_BUILTIN_HEADER_END = /^\$PRODUCES /m
/** What may stand between two strings that a program prints as consecutive lines. */
const BETWEEN_PRINTED_LINES = /^[\s,;+\\]*(print[ \t]+)?$/
const STRING_LITERAL = /^("""|'''|"|')([\s\S]*)\1$/
const ESCAPED_LAYOUT: Readonly<Record<string, string>> = { "\n": "", n: "\n", t: "\t" }

/** Whether a file has no prose outside comments and strings, where `license` may name a variable. */
function isCode(path: string): boolean {
  return commentStyle(path) === COMMENT_STYLE.C || /\.(awk|py)$/.test(sourceExtension(path))
}

/** Scripts, tables and templates have many names, so an unknown one is read by how it opens. */
function styleOfOpening(text: string): CommentStyle | undefined {
  const opening = text.trimStart()
  if (/^\/[/*]/.test(opening)) return COMMENT_STYLE.C
  return opening.startsWith("#") ? COMMENT_STYLE.HASH : undefined
}

function comments(style: CommentStyle | undefined, text: string): string[] {
  if (style === undefined) return []
  if (style !== COMMENT_STYLE.HASH) return commentNotices(style, text)
  return text.split(HASH_RULE).flatMap((part) => commentNotices(style, part))
}

function printedText(literal: string): string {
  const content = STRING_LITERAL.exec(literal)?.[2] ?? ""
  return content
    .replace(/\\([\s\S])/g, (_, character: string) => ESCAPED_LAYOUT[character] ?? character)
    .replace(/\n$/, "")
}

/** The strings in a program, with those it prints as consecutive lines joined. */
function printedTexts(style: CommentStyle, text: string): string[] {
  const printed: string[][] = []
  let end = -1
  for (const match of text.matchAll(style)) {
    if (match[1] !== undefined) continue
    const line = printedText(match[0])
    if (end >= 0 && BETWEEN_PRINTED_LINES.test(text.slice(end, match.index))) {
      printed.at(-1)?.push(line)
    } else {
      printed.push([line])
    }
    end = match.index + match[0].length
  }
  return printed.map((lines) => lines.join("\n"))
}

function textWithout(text: string, parts: readonly string[]): string {
  return parts.reduce((rest, part) => rest.replace(part, () => ""), text)
}

/** Whether a string is more than a key such as `"copyright"`. */
function hasWords(text: string): boolean {
  return /\S\s+\S/.test(text)
}

/** Notices a program prints, such as the header of the file it generates, or in a docstring. */
function stringNotices(style: CommentStyle, text: string): string[] {
  return printedTexts(style, text)
    .filter((printed) => hasWords(printed) && isNotice(printed))
    .flatMap((printed) => {
      const found = commentNotices(COMMENT_STYLE.C, printed)
      return found.concat(noticeParagraphs(textWithout(printed, found)))
    })
}

/** The plain text that opens one of Bash's `.def` files, before its directives and C. */
function bashBuiltinHeader(path: string, text: string): string {
  const end = path.endsWith(".def") ? text.search(BASH_BUILTIN_HEADER_END) : -1
  return text.slice(0, Math.max(0, end))
}

/**
 * Every notice in a file a build generates others from, whose text can end up in them. Fails on a
 * notice it cannot read, unless `unshipped` says why that one does not ship.
 */
export function inputNotices(
  path: string,
  text: string,
  unshipped: UnshippedNotices = {},
): string[] {
  const header = bashBuiltinHeader(path, text)
  const body = text.slice(header.length)
  const style = commentStyle(path) ?? styleOfOpening(body)
  const read = noticeParagraphs(header).concat(comments(style, body))
  const printed = style !== undefined && isCode(path) ? stringNotices(style, body) : []
  const isUnread = !isCode(path) && isNotice(textWithout(body, read))
  if (Object.hasOwn(unshipped, path)) {
    assert.ok(isUnread || printed.length > 0, `${path} has no notice to leave out`)
    return read
  }
  assert.ok(!isUnread, `${path} has a notice that cannot be read: ship it or say why it does not`)
  return read.concat(printed)
}

/** The upstream files a build read, as paths inside the source. */
export interface SourceFiles {
  /** Files a compiler opened. */
  readonly files: readonly string[]
  /** Files that others are generated from. */
  readonly inputs: readonly string[]
}

/**
 * The notices of every file a build read. A compiled file's are in its comments: the program may
 * print others of its own.
 */
export function sourceFileNotices(
  root: string,
  { files, inputs }: SourceFiles,
  unshipped: UnshippedNotices = {},
): FileNotice[] {
  const generatedFrom = new Set(inputs)
  const stale = Object.keys(unshipped).filter((path) => !generatedFrom.has(path))
  assert.deepEqual(
    stale,
    [],
    "These files have a notice that does not ship, but no build reads them",
  )
  return fileNotices(root, files.concat(inputs), (path, text) =>
    generatedFrom.has(path) ? inputNotices(path, text, unshipped) : noticeComments(path, text),
  )
}
