import {
  COMMENT_STYLE,
  commentNotices,
  isNotice,
  noticeParagraphs,
  type CommentStyle,
} from "./compiled-notices.ts";

/** What may stand between two strings that a program prints as consecutive lines. */
const BETWEEN_PRINTED_LINES = [
  // Adjacent strings, and the items of a table.
  /^[\s,;+\\]*$/,
  // Statements without parentheses, as in awk.
  /^\s*;?\s*printf?[ \t]+$/,
  // Calls such as `puts("")`, `fputs("", file)`, `fprintf(file, "")` and `file.write("")`.
  /^(\s*,\s*\w+)?\s*\)[\s;]*([\w.]+\.)?(\w*print\w*|f?puts|write)\s*\(\s*(\w+\s*,\s*)?\w{0,2}$/,
] as const;
/** Opens the values of a Python template, as in `template % ("2001 First", "First")`. */
const TEMPLATE_VALUES_START = /%\s*\([^()]*$/;
const STRING_LITERAL = /^("""|'''|"|')([\s\S]*)\1$/;
const ESCAPED_LAYOUT: Readonly<Record<string, string>> = { "\n": "", n: "\n", t: "\t" };
/** Only at the edge of a line, because a path pattern such as `licenses/*` has one too. */
const COMMENT_DELIMITER = /^\s*\/\*|\*\/\s*$/m;

function printedText(literal: string): string {
  const content = STRING_LITERAL.exec(literal)?.[2] ?? "";
  return content
    .replace(/\\([\s\S])/g, (_, character: string) => ESCAPED_LAYOUT[character] ?? character)
    .replace(/\n$/, "");
}

/** The strings in a program, with those it prints as consecutive lines joined. */
function printedTexts(style: CommentStyle, text: string): string[] {
  const printed: string[][] = [];
  let end = -1;
  let inTemplateValues = false;
  for (const match of text.matchAll(style)) {
    if (match[1] !== undefined) continue;
    const line = printedText(match[0]);
    const between = text.slice(Math.max(0, end), match.index);
    inTemplateValues =
      TEMPLATE_VALUES_START.test(between) || (inTemplateValues && !between.includes(")"));
    const isNextValue = inTemplateValues && between.includes(",");
    const isNextLine = BETWEEN_PRINTED_LINES.some((separator) => separator.test(between));
    if (end >= 0 && isNextLine && !isNextValue) {
      printed.at(-1)?.push(line);
    } else {
      printed.push([line]);
    }
    end = match.index + match[0].length;
  }
  return printed.map((lines) => lines.join("\n"));
}

export function textWithout(text: string, parts: readonly string[]): string {
  return parts.reduce((rest, part) => rest.replace(part, () => ""), text);
}

/** Whether a string is more than a key such as `"copyright"`. */
function hasWords(text: string): boolean {
  return /\S\s+\S/.test(text);
}

/** Notices a program prints, such as the header of the file it generates, or in a docstring. */
export function printedNotices(style: CommentStyle, text: string): string[] {
  return printedTexts(style, text)
    .filter((printed) => hasWords(printed) && isNotice(printed))
    .flatMap((printed) => {
      const found = commentNotices(COMMENT_STYLE.C, printed);
      return found.concat(noticeParagraphs(textWithout(printed, found)));
    });
}

/** Whether a printed notice is a piece of a comment whose other lines are printed elsewhere. */
export function isPartOfComment(notice: string): boolean {
  return COMMENT_DELIMITER.test(notice.replace(/\/\*[\s\S]*?\*\//g, ""));
}
