import {
  COMMENT_STYLE,
  commentNotices,
  isNotice,
  noticeParagraphs,
  type CommentStyle,
} from "./compiled-notices.ts"

/** What may stand between two strings that a program prints as consecutive lines. */
const BETWEEN_PRINTED_LINES = [
  // Adjacent strings, and the items of a table.
  /^[\s,;+\\]*$/,
  // Statements without parentheses, as in awk.
  /^\s*;?\s*printf?[ \t]+$/,
  // Calls such as `puts("")`, `fputs("", file)`, `fprintf(file, "")` and `file.write("")`.
  /^(\s*,\s*\w+)?\s*\)[\s;]*([\w.]+\.)?(\w*print\w*|f?puts|write)\s*\(\s*(\w+\s*,\s*)?\w{0,2}$/,
] as const
/** In Python a comma separates the arguments of a call, such as the values of a template. */
const BETWEEN_PYTHON_LINES = [/^[\s+\\]*$/].concat(BETWEEN_PRINTED_LINES.slice(1))
const STRING_LITERAL = /^("""|'''|"|')([\s\S]*)\1$/
const ESCAPED_LAYOUT: Readonly<Record<string, string>> = { "\n": "", n: "\n", t: "\t" }
const COMMENT_DELIMITER = /\/\*|\*\//

function printedText(literal: string): string {
  const content = STRING_LITERAL.exec(literal)?.[2] ?? ""
  return content
    .replace(/\\([\s\S])/g, (_, character: string) => ESCAPED_LAYOUT[character] ?? character)
    .replace(/\n$/, "")
}

/** The strings in a program, with those it prints as consecutive lines joined. */
function printedTexts(path: string, style: CommentStyle, text: string): string[] {
  const separators = path.includes(".py") ? BETWEEN_PYTHON_LINES : BETWEEN_PRINTED_LINES
  const printed: string[][] = []
  let end = -1
  for (const match of text.matchAll(style)) {
    if (match[1] !== undefined) continue
    const line = printedText(match[0])
    const between = text.slice(end, match.index)
    if (end >= 0 && separators.some((separator) => separator.test(between))) {
      printed.at(-1)?.push(line)
    } else {
      printed.push([line])
    }
    end = match.index + match[0].length
  }
  return printed.map((lines) => lines.join("\n"))
}

export function textWithout(text: string, parts: readonly string[]): string {
  return parts.reduce((rest, part) => rest.replace(part, () => ""), text)
}

/** Whether a string is more than a key such as `"copyright"`. */
function hasWords(text: string): boolean {
  return /\S\s+\S/.test(text)
}

/** Notices a program prints, such as the header of the file it generates, or in a docstring. */
export function printedNotices(path: string, style: CommentStyle, text: string): string[] {
  return printedTexts(path, style, text)
    .filter((printed) => hasWords(printed) && isNotice(printed))
    .flatMap((printed) => {
      const found = commentNotices(COMMENT_STYLE.C, printed)
      return found.concat(noticeParagraphs(textWithout(printed, found)))
    })
}

/** Whether a printed notice is a piece of a comment whose other lines are printed elsewhere. */
export function isPartOfComment(notice: string): boolean {
  return COMMENT_DELIMITER.test(notice.replace(/\/\*[\s\S]*?\*\//g, ""))
}
