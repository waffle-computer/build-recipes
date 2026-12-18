import assert from "node:assert/strict"
import { readdirSync, readFileSync } from "node:fs"
import { basename, join, relative } from "node:path"
import {
  hasCommentSyntax,
  noticeComments,
  readSourceText,
  recordsNotice,
} from "../../../tools/notices/compiled-notices.ts"
import {
  compiledSourceNotices,
  readCompiledSources,
  type CompiledUpstream,
} from "../../../tools/notices/compiled-sources.ts"
import { ninjaBuildSources } from "../../../tools/notices/ninja-sources.ts"

export interface FinishedBuild {
  readonly ninja: string
  readonly buildDir: string
  readonly sourceDir: string
  /** The library's own CMake targets; its test programs are not shipped. */
  readonly targets: readonly string[]
  /** Installed headers, which every consumer compiles. */
  readonly includeDir: string
}

/** The files whose text ends up in an installed library or in a program that includes it. */
export interface LibrarySources {
  /** Paths inside the upstream source. */
  readonly files: readonly string[]
  /** Every notice in a file the build wrote. */
  readonly generated: readonly GeneratedNotice[]
}

export interface GeneratedNotice {
  readonly path: string
  readonly text: string
}

function filesUnder(directory: string): string[] {
  return readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .toSorted()
}

/** How many names two paths share, counted from the end. */
function sharedPathEnd(left: string, right: string): number {
  const names = right.split("/").toReversed()
  const different = left
    .split("/")
    .toReversed()
    .findIndex((name, index) => name !== names[index])
  return different < 0 ? names.length : different
}

/**
 * The upstream file an installed header is an exact copy of. Identical files can share a name, as
 * Eigen's `InternalHeaderCheck.h` files do, so the one whose directories match best is taken.
 */
function upstreamCopy(candidates: readonly string[], header: string): string | undefined {
  const bytes = readFileSync(header)
  const copies = candidates
    .filter((path) => basename(path) === basename(header) && readFileSync(path).equals(bytes))
    .toSorted((left, right) => sharedPathEnd(right, header) - sharedPathEnd(left, header))
  return copies[0]
}

function builtFiles({ ninja, buildDir, targets }: FinishedBuild): string[] {
  // A header-only library compiles nothing of its own.
  if (targets.length === 0) return []
  return ninjaBuildSources(ninja, buildDir, targets)
}

/** Upstream files a generated one took its notice from, such as `name.h` or `name.h.in`. */
function noticeOrigins(candidates: readonly string[], { path, text }: GeneratedNotice): string[] {
  return candidates
    .filter((candidate) => basename(candidate).startsWith(basename(path)))
    .filter((candidate) => hasCommentSyntax(candidate))
    .filter((candidate) => noticeComments(candidate, readSourceText(candidate)).includes(text))
}

export function librarySources(build: FinishedBuild): LibrarySources {
  const upstream = filesUnder(build.sourceDir)
  const installed = filesUnder(build.includeDir).map(
    (header) => upstreamCopy(upstream, header) ?? header,
  )
  const read = Array.from(new Set(builtFiles(build).concat(installed)))
  const inside = (directory: string) => read.filter((path) => path.startsWith(`${directory}/`))
  const generated = inside(build.buildDir)
    .concat(inside(build.includeDir))
    .flatMap((path) => noticeComments(path, readSourceText(path)).map((text) => ({ path, text })))
  // CMake scripts can read a source without Ninja knowing, as zlib's does with `zconf.h`.
  const origins = generated.flatMap((notice) => noticeOrigins(upstream, notice))
  const files = new Set(inside(build.sourceDir).concat(origins))
  return {
    files: Array.from(files, (path) => relative(build.sourceDir, path)).toSorted(),
    generated,
  }
}

/**
 * Fail when a build compiled or installed an upstream file its list lacks, or wrote a file whose
 * notice is not among the recorded ones.
 */
export function assertLibrarySourcesRecorded(
  upstream: CompiledUpstream,
  { files, generated }: LibrarySources,
): void {
  const listed = new Set(readCompiledSources(upstream).files)
  assert.deepEqual(
    files.filter((path) => !listed.has(path)),
    [],
    `${upstream.name} compiles files its list lacks; run ${upstream.recordCommand}`,
  )
  const recorded = compiledSourceNotices(upstream)
  for (const { path, text } of generated) {
    assert.ok(
      recordsNotice(recorded, text),
      `${path} is generated with a notice its sources lack:\n${text}`,
    )
  }
}
