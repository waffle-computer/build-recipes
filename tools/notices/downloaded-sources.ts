import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { FAMILY, type KnownFamily } from "../release-schema.ts"

interface UpstreamRevision {
  readonly upstream: string
  readonly revision: string
}

interface GitRevision {
  readonly repository: string
  readonly revision: string
}

/**
 * Where a recipe gets upstream source that the family's source archive lacks. Each is pinned by a
 * SHA-256 or a commit. Only permissive programs may have any.
 */
export function downloadedSourcesForFamily(
  family: KnownFamily,
  repoRoot: string,
): readonly string[] {
  const read = (path: string): unknown =>
    JSON.parse(readFileSync(resolve(repoRoot, "packages", family, path), "utf8"))
  if (family === FAMILY.AWK) {
    return [(read("sources.lock.json") as { upstream: { archive: string } }).upstream.archive]
  }
  if (family === FAMILY.GREP) {
    return [(read("sources.lock.json") as { upstream: { baseUrl: string } }).upstream.baseUrl]
  }
  if (family === FAMILY.RIPGREP) {
    const { upstream, revision } = read("build-recipe.json") as UpstreamRevision
    return [`https://codeload.github.com/${upstream}/tar.gz/${revision}`]
  }
  if (family === FAMILY.COREUTILS) {
    const { repository, revision } = read("provenance/file-operations.source.json") as GitRevision
    return [`${repository}/tree/${revision}`]
  }
  return []
}
