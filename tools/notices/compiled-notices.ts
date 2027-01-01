import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { extname, join, relative } from "node:path";
import type { NoticeSection } from "./source-notices.ts";

// Each matches a comment in its first group. Quoted strings come first so a comment marker inside
// one does not open a comment. A character constant is short, which keeps a Rust lifetime from
// pairing with a later apostrophe.
const C_COMMENT =
  /"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n]){1,4}'|(\/\*[\s\S]*?\*\/|\/\/[^\n]*(?:\n[ \t]*\/\/[^\n]*)*)/g;
const HASH_COMMENT =
  /"""[\s\S]*?"""|'''[\s\S]*?'''|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|(#[^\n]*(?:\n[ \t]*#[^\n]*)*)/g;
// Wayland protocols keep their license in a `<copyright>` element, Khronos registries in `<comment>`.
const XML_COMMENT = /(<!--[\s\S]*?-->|<(copyright|comment)>[\s\S]*?<\/\2>)/g;
// JSON has no comments, so a notice is the value of a key: one string or a list of lines.
const JSON_NOTICE =
  /("(?:copyright|license|_comment)"\s*:\s*(?:\[(?:"(?:\\.|[^"\\])*"|[^"\]])*\]|"(?:\\.|[^"\\])*"))/g;
// libpng's option tables have `#` comments, and `com` lines that are copied into the header.
const OPTION_TABLE_COMMENT = /((?:^com\b[^\n]*(?:\n|$))+|#[^\n]*(?:\n[ \t]*#[^\n]*)*)/gm;

export const COMMENT_STYLE = { C: C_COMMENT, HASH: HASH_COMMENT } as const;
export type CommentStyle = RegExp;

const COMMENT_SYNTAX: ReadonlyMap<string, CommentStyle> = new Map(
  [
    ".c",
    ".cc",
    ".cpp",
    ".cxx",
    ".def",
    ".glsl",
    ".h",
    ".hh",
    ".hpp",
    ".hpp11",
    ".hxx",
    ".inc",
    ".inl",
    ".l",
    ".ll",
    ".rs",
    ".S",
    ".y",
    ".yy",
  ]
    .map((extension): [string, CommentStyle] => [extension, C_COMMENT])
    .concat(
      [".py", ".yaml"].map((extension): [string, CommentStyle] => [extension, HASH_COMMENT]),
      [[".xml", XML_COMMENT]],
    ),
);

/** Tables, grammars and scripts that builds generate code from, which no compiler opens. */
const GENERATOR_SYNTAX: ReadonlyMap<string, CommentStyle> = new Map(
  [".awk", ".csv", ".jq", ".rnc", ".sh"]
    .map((extension): [string, CommentStyle] => [extension, HASH_COMMENT])
    .concat([
      [".dfa", OPTION_TABLE_COMMENT],
      [".dtd", XML_COMMENT],
      [".json", JSON_NOTICE],
    ]),
);

// Matched against a comment without its decoration, so a phrase may span lines. `(c)` alone also
// marks list items and function arguments, so it needs a year. File permissions are granted too, so
// the wording around "permission" has to be a license's.
const NOTICE_TEXT = new RegExp(
  [
    "copyright",
    "© ?[a-z0-9]",
    String.raw`\(c\) ?[^();]{0,60}\b(19|20)\d{2}\b`,
    "licen[cs]",
    "public domain",
    "all rights reserved",
    "permission to (use|copy|modify|distribute)",
    "permission is (hereby |freely )?(granted|given),? (to (any|copy|deal|make|modify|redistribute|reproduce|use)|for|free|provided|under|without)",
    "redistribution",
    "(you|may|can|freely|to) redistribute",
    "(no|without( any)?) warrant",
    String.raw`creativecommons\.org`,
  ].join("|"),
  "i",
);
// uutils heads every file with this pointer to its LICENSE file. It is not a notice itself.
const LICENSE_POINTER =
  /For the full copyright and license information, please view the LICENSE( file that was distributed with this source code\.?)?/gi;

export function readSourceText(path: string): string {
  const bytes = readFileSync(path);
  const text = bytes.toString("utf8");
  // A few old sources are latin1, which is not valid UTF-8.
  return text.includes("\uFFFD") ? bytes.toString("latin1") : text;
}

/** Forms of `name.h` a build starts from, such as `name.h.in`, `name.h.cmake` or a prebuilt copy. */
const TEMPLATE_SUFFIX = /(\.cmake)?\.in$|\.(cmake(in)?|prebuilt)$/;

/** The extension of a file, or of the one a template makes. */
export function sourceExtension(path: string): string {
  return extname(path.replace(TEMPLATE_SUFFIX, ""));
}

/** How a kind of file writes comments, when it is a known one. */
export function commentStyle(path: string): CommentStyle | undefined {
  const extension = sourceExtension(path);
  return COMMENT_SYNTAX.get(extension) ?? GENERATOR_SYNTAX.get(extension);
}

/** Whether notices can be read from a file. Build scripts, objects and data files have none. */
export function hasCommentSyntax(path: string): boolean {
  return commentStyle(path) !== undefined;
}

function styledComments(style: CommentStyle, text: string): string[] {
  return Array.from(text.matchAll(style), (match) => (match[1] ?? "").trim());
}

/** Every comment in a source file. */
export function sourceComments(path: string, text: string): string[] {
  const style = commentStyle(path);
  assert.ok(style, `No comment syntax is known for ${path}`);
  return styledComments(style, text);
}

/** Whether a text has a copyright line or license terms in it. */
export function isNotice(text: string): boolean {
  return NOTICE_TEXT.test(withoutDecoration(text).replace(LICENSE_POINTER, ""));
}

function withoutComments(style: CommentStyle, text: string): string {
  return text.replace(style, (match: string, comment?: string) =>
    comment === undefined ? match : "",
  );
}

/** Comments of one style in `text` that carry a copyright line or license terms. */
export function commentNotices(style: CommentStyle, text: string): string[] {
  return styledComments(style, text).filter(isNotice);
}

/**
 * Comments in a source file that carry a copyright line or license terms. A compiled or installed
 * file without an extension is read as a C++ header, such as `Eigen/Core`, and refused when it has
 * notice text outside C++ comments.
 */
export function noticeComments(path: string, text: string): string[] {
  if (extname(path) !== "") return sourceComments(path, text).filter(isNotice);
  const unread = isNotice(withoutComments(COMMENT_STYLE.C, text));
  assert.ok(!unread, `No comment syntax is known for ${path}`);
  return commentNotices(COMMENT_STYLE.C, text);
}

/** Paragraphs of plain text that carry a copyright line or license terms. */
export function noticeParagraphs(text: string): string[] {
  return text
    .split(/\n\s*\n/)
    .map((paragraph) => paragraph.trim())
    .filter(isNotice);
}

const COPYRIGHT_LINE = /(copyright|\(c\)|©).*\d{4}/i;

function withoutDecoration(text: string): string {
  return text.replace(/[\s/*#]+/g, " ").trim();
}

/** Whether every line of `notice` is in the recorded notices, whatever its comment style. */
export function recordsNotice(recorded: string, notice: string): boolean {
  const text = withoutDecoration(recorded);
  return notice.split("\n").every((line) => text.includes(withoutDecoration(line)));
}

interface NoticeGroup {
  readonly body: string;
  /** Copyright lines of every notice in the group, without comment marks. */
  readonly copyrights: Set<string>;
  readonly paths: Set<string>;
}

function copyrightLines(notice: string): string[] {
  return notice
    .split("\n")
    .filter((line) => COPYRIGHT_LINE.test(line))
    .map(withoutDecoration);
}

/** What a notice says apart from its copyright lines, whatever its comment style. */
function noticeTerms(notice: string): string {
  const terms = notice.split("\n").filter((line) => !COPYRIGHT_LINE.test(line));
  return withoutDecoration(terms.join("\n"));
}

function groupSection(name: string, { body, copyrights, paths }: NoticeGroup): NoticeSection {
  const [first] = paths;
  const heading = `${name} / ${first}${paths.size > 1 ? ` and ${paths.size - 1} more` : ""}`;
  const shown = new Set(copyrightLines(body));
  const others = Array.from(copyrights).filter((line) => !shown.has(line));
  if (others.length === 0) return { heading, body };
  return { heading, body: `${body}\n\nThe same notice also appears with:\n\n${others.join("\n")}` };
}

/** One section per heading: the license closure looks sections up by it. */
function joinSameHeading(sections: readonly NoticeSection[]): NoticeSection[] {
  const bodies = new Map<string, string[]>();
  for (const { heading, body } of sections) {
    const known = bodies.get(heading);
    if (known) known.push(body);
    else bodies.set(heading, [body]);
  }
  return Array.from(bodies, ([heading, parts]) => ({ heading, body: parts.join("\n\n") }));
}

/** A notice comment and the file it is in. */
export interface FileNotice {
  readonly path: string;
  readonly text: string;
}

/** Every notice comment in `files`, which are paths inside `root`. */
export function fileNotices(
  root: string,
  files: readonly string[],
  readNotices: (path: string, text: string) => string[] = noticeComments,
): FileNotice[] {
  return files
    .toSorted()
    .flatMap((path) =>
      readNotices(path, readSourceText(join(root, path))).map((text) => ({ path, text })),
    );
}

/**
 * One section per distinct notice. Notices that differ only in their copyright lines share one
 * section, which lists all of those lines.
 */
export function noticeSections(name: string, notices: readonly FileNotice[]): NoticeSection[] {
  const groups = new Map<string, NoticeGroup>();
  for (const { path, text } of notices) {
    const terms = noticeTerms(text);
    const group = groups.get(terms) ?? { body: text, copyrights: new Set(), paths: new Set() };
    for (const line of copyrightLines(text)) group.copyrights.add(line);
    group.paths.add(path);
    groups.set(terms, group);
  }
  return joinSameHeading(Array.from(groups.values(), (group) => groupSection(name, group)));
}

/** Every distinct notice comment in `files`, which are paths inside `root`. */
export function distinctNoticeSections(
  name: string,
  root: string,
  files: readonly string[],
): NoticeSection[] {
  return noticeSections(name, fileNotices(root, files));
}

const LICENSE_FILE = new RegExp(
  [
    // LICENSE, COPYING3.LIB, GPLv2, LGPL-2.1, but not a source file such as license.c.
    String.raw`^(licen[cs]es?|copying\d?|copyrights?|notices?|unlicense|patents|[al]?gpl(v?\d[\d.]*)?)([._-](?!(py|rs|[ch])$)|$)`,
    // MIT-LICENSE, BSD.txt, BSD-3-Clause, Apache-2.0, but not a manual page such as zlib.3.
    String.raw`^[a-z0-9.]+[._-](licen[cs]e|copying)(\.(txt|md))?$`,
    String.raw`^(apache-[12]\.[01]|bsd(-[0-4]-clause)?|isc|mit|mpl-[12]\.[01])(\.(txt|md))?$`,
  ].join("|"),
  "i",
);

function isFileOrLinkToOne(path: string): boolean {
  return statSync(path, { throwIfNoEntry: false })?.isFile() ?? false;
}

function filesUnder(root: string, excluded: RegExp, included: (name: string) => boolean): string[] {
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => included(entry.name))
    .map((entry) => relative(root, join(entry.parentPath, entry.name)))
    .filter((path) => !excluded.test(path) && isFileOrLinkToOne(join(root, path)))
    .toSorted();
}

export function isLicenseFile(name: string): boolean {
  return LICENSE_FILE.test(name);
}

/** License files under `root`, as sorted paths inside it. */
export function licenseFilesUnder(root: string, excluded: RegExp): string[] {
  return filesUnder(root, excluded, isLicenseFile);
}

/** Files under `root` whose comments can be read, as sorted paths inside it. */
export function sourceFilesUnder(root: string, excluded: RegExp): string[] {
  return filesUnder(root, excluded, (name) => COMMENT_SYNTAX.has(extname(name)));
}
