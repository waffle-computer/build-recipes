import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { assertNonEmptyString, assertPlainObject } from "../json-strict.ts";
import {
  COMMENT_STYLE,
  commentNotices,
  commentStyle,
  fileNotices,
  noticeComments,
  noticeParagraphs,
  sourceExtension,
  type CommentStyle,
  type FileNotice,
} from "./compiled-notices.ts";
import { isPartOfComment, printedNotices, textWithout } from "./printed-notices.ts";

/** Why the notices in a build input that are outside its comments do not ship. */
export interface UnshippedNotice {
  readonly reason: string;
  /** Digest of those notices, so that the reason does not cover others. */
  readonly sha256: string;
}

export type UnshippedNotices = Readonly<Record<string, UnshippedNotice>>;

export function parseUnshippedNotices(value: unknown, label: string): UnshippedNotices {
  assert.ok(value !== null && typeof value === "object" && !Array.isArray(value), label);
  return Object.fromEntries(
    Object.entries(value).map(([path, entry]) => {
      const at = `${label}.${path}`;
      const { reason, sha256 } = assertPlainObject(entry, at, ["reason", "sha256"]);
      return [
        path,
        {
          reason: assertNonEmptyString(reason, `${at}.reason`),
          sha256: assertNonEmptyString(sha256, `${at}.sha256`),
        },
      ];
    }),
  );
}

/** Frames a notice in ncurses' tables, where a long manual follows it in the same comment. */
const HASH_RULE = /^#{20,}$/m;
const BASH_BUILTIN_HEADER_END = /^\$PRODUCES /m;
/**
 * A notice outside comments and strings. There `license` alone may name a variable, `COPYRIGHT_YEAR`
 * a constant, and `(c)` can be the argument of a call.
 */
const NOTICE_LINE = new RegExp(
  [
    String.raw`(\bcopyright\b|©|(?<!\w)\(c\)) ?[^();]{0,60}\b(19|20)\d{2}\b`,
    "all rights reserved",
    "SPDX-License-Identifier:",
    "permission is hereby granted",
  ].join("|"),
  "i",
);

/** Whether a file has no prose outside comments and strings, where `license` may name a variable. */
function isCode(path: string): boolean {
  return commentStyle(path) === COMMENT_STYLE.C || /\.(awk|py)$/.test(sourceExtension(path));
}

/** Scripts, tables and templates have many names, so an unknown one is read by how it opens. */
function styleOfOpening(text: string): CommentStyle | undefined {
  const opening = text.trimStart();
  if (/^\/[/*]/.test(opening)) return COMMENT_STYLE.C;
  return opening.startsWith("#") ? COMMENT_STYLE.HASH : undefined;
}

function comments(style: CommentStyle | undefined, text: string): string[] {
  if (style === undefined) return [];
  if (style !== COMMENT_STYLE.HASH) return commentNotices(style, text);
  return text.split(HASH_RULE).flatMap((part) => commentNotices(style, part));
}

/** The plain text that opens one of Bash's `.def` files, before its directives and C. */
function bashBuiltinHeader(path: string, text: string): string {
  const end = path.endsWith(".def") ? text.search(BASH_BUILTIN_HEADER_END) : -1;
  return text.slice(0, Math.max(0, end));
}

/** Notices of an input that are in none of the places a notice is read from. */
function unreadNotices(
  path: string,
  style: CommentStyle | undefined,
  text: string,
  read: readonly string[],
): string[] {
  if (style === undefined || !isCode(path)) return noticeParagraphs(textWithout(text, read));
  const code = text.replace(style, " ");
  return code.split("\n").filter((line) => NOTICE_LINE.test(line));
}

function assertLeftOut(path: string, notices: readonly string[], sha256: string): void {
  assert.ok(notices.length > 0, `${path} has no notice to leave out`);
  const text = notices.join("\n\n");
  const actual = createHash("sha256").update(text).digest("hex");
  assert.ok(
    actual === sha256,
    `The notices in ${path} that do not ship changed. If the reason still holds, record ${actual}:\n${text}`,
  );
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
  const header = bashBuiltinHeader(path, text);
  const body = text.slice(header.length);
  const style = commentStyle(path) ?? styleOfOpening(body);
  const read = noticeParagraphs(header).concat(comments(style, body));
  const printed = style !== undefined && isCode(path) ? printedNotices(style, body) : [];
  const unread = unreadNotices(path, style, body, read);
  if (Object.hasOwn(unshipped, path)) {
    assertLeftOut(path, printed.concat(unread), unshipped[path]?.sha256 ?? "");
    return read;
  }
  const missed = unread.concat(printed.filter(isPartOfComment));
  assert.ok(
    missed.length === 0,
    `${path} has a notice that cannot be read. Ship it or say why it does not:\n${missed.join("\n\n")}`,
  );
  return read.concat(printed);
}

/** The upstream files a build read, as paths inside the source. */
export interface SourceFiles {
  /** Files a compiler opened. */
  readonly files: readonly string[];
  /** Files that others are generated from. */
  readonly inputs: readonly string[];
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
  const generatedFrom = new Set(inputs);
  const stale = Object.keys(unshipped).filter((path) => !generatedFrom.has(path));
  assert.deepEqual(
    stale,
    [],
    "These files have a notice that does not ship, but no build reads them",
  );
  return fileNotices(root, files.concat(inputs), (path, text) =>
    generatedFrom.has(path) ? inputNotices(path, text, unshipped) : noticeComments(path, text),
  );
}
