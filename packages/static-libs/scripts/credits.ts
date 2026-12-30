import assert from "node:assert/strict"
import { join } from "node:path"
import {
  hasCommentSyntax,
  readSourceText,
  sourceComments,
} from "../../../tools/notices/compiled-notices.ts"

/** Phrases that only a credit uses. */
const CREDIT_PHRASES = [
  "(?:adapted|borrowed|lifted|ported|translated) from",
  "ported to [^.;]*? from",
  "ports? of",
  "based on (?:the )?(?:work|(?:source )?code) (?:of|by|from|in)",
]

/** Phrases that ordinary comments use too, so one counts only when its sentence also has a URL. */
const PHRASES_WITH_URL = ["(?:copied|derived|taken) from", "translation of", "based on"]

const SENTENCE_END = String.raw`(?=[.;](?:\s|$)|$)`
const URL_IN_SENTENCE = String.raw`(?=(?:(?![.;]\s).)*https?://)`

/**
 * A comment that says where code came from, such as "adapted from the work of ...", up to the end
 * of its sentence. Nothing in it is a copyright or license notice, so the recorded notices miss it.
 * A credit in other words than these is not found.
 */
const CREDIT = new RegExp(
  String.raw`\b(?:${CREDIT_PHRASES.join("|")}|(?:${PHRASES_WITH_URL.join("|")})\b${URL_IN_SENTENCE})\b.*?${SENTENCE_END}`,
  "gi",
)

function commentProse(comment: string): string {
  return comment.replace(/\s*\*\/$/, "").replace(/\s*\n[\s/*]*/g, " ")
}

/** Every credit in the comments of `files`, which are paths inside `root`. */
export function sourceCredits(root: string, files: readonly string[]): string[] {
  const credits = files
    .filter(hasCommentSyntax)
    .flatMap((path) => sourceComments(path, readSourceText(join(root, path))))
    .flatMap((comment) => commentProse(comment).match(CREDIT) ?? [])
  const uniqueCredits = Array.from(new Set(credits))
  uniqueCredits.sort()
  return uniqueCredits
}

/** Fail unless the lock accounts for exactly the credits in the source a build compiles. */
export function verifyCredits(
  library: string,
  listed: Readonly<Record<string, string>>,
  source: { readonly root: string; readonly files: readonly string[] },
): void {
  const actual = sourceCredits(source.root, source.files)
  const expected = Object.keys(listed)
  expected.sort()
  assert.deepEqual(
    actual,
    expected,
    `${library} credits other code than its lock lists; check which license that code needs`,
  )
}
