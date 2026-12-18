import assert from "node:assert/strict"
import { join } from "node:path"
import {
  hasCommentSyntax,
  readSourceText,
  sourceComments,
} from "../../../tools/notices/compiled-notices.ts"

/**
 * A comment that says where code came from, such as "adapted from the work of ...", up to the end
 * of its sentence. Nothing in it is a copyright or license notice, so the recorded notices miss it.
 */
const CREDIT =
  /\b(?:(?:adapted|borrowed|lifted|ported|translated) from|based on the work of)\b.*?(?=[.;](?:\s|$)|$)/gi

function commentProse(comment: string): string {
  return comment.replace(/\s*\*\/$/, "").replace(/\s*\n[\s/*]*/g, " ")
}

/** Every credit in the comments of `files`, which are paths inside `root`. */
export function sourceCredits(root: string, files: readonly string[]): string[] {
  const credits = files
    .filter(hasCommentSyntax)
    .flatMap((path) => sourceComments(path, readSourceText(join(root, path))))
    .flatMap((comment) => commentProse(comment).match(CREDIT) ?? [])
  return Array.from(new Set(credits)).toSorted()
}

/** Fail unless the lock accounts for exactly the credits in the source a build compiles. */
export function verifyCredits(
  library: string,
  listed: Readonly<Record<string, string>>,
  source: { readonly root: string; readonly files: readonly string[] },
): void {
  assert.deepEqual(
    sourceCredits(source.root, source.files),
    Object.keys(listed).toSorted(),
    `${library} credits other code than its lock lists; check which license that code needs`,
  )
}
