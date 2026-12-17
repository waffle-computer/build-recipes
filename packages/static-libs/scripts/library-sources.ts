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
  /** Absolute paths of files the build wrote. */
  readonly generated: readonly string[]
}

const RECORD_LIBRARY_COMMAND = "bun packages/static-libs/scripts/cli.ts record"

function filesUnder(directory: string): string[] {
  return readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
}

/** The upstream file an installed header is an exact copy of. */
function upstreamCopy(candidates: readonly string[], header: string): string | undefined {
  const bytes = readFileSync(header)
  return candidates.find(
    (path) => basename(path) === basename(header) && readFileSync(path).equals(bytes),
  )
}

function builtFiles({ ninja, buildDir, targets }: FinishedBuild): string[] {
  // A header-only library compiles nothing of its own.
  if (targets.length === 0) return []
  const { compiled, inputs } = ninjaBuildSources(ninja, buildDir, targets)
  return inputs.filter(hasCommentSyntax).concat(compiled)
}

export function librarySources(build: FinishedBuild): LibrarySources {
  const upstream = filesUnder(build.sourceDir)
  const installed = filesUnder(build.includeDir).map(
    (header) => upstreamCopy(upstream, header) ?? header,
  )
  const read = new Set(builtFiles(build).concat(installed))
  const inside = (directory: string) =>
    Array.from(read).filter((path) => path.startsWith(`${directory}/`))
  return {
    files: inside(build.sourceDir)
      .map((path) => relative(build.sourceDir, path))
      .toSorted(),
    generated: inside(build.buildDir).concat(inside(build.includeDir)),
  }
}

function assertGeneratedNoticesRecorded(recorded: string, path: string): void {
  for (const notice of noticeComments(path, readSourceText(path))) {
    assert.ok(
      recordsNotice(recorded, notice),
      `${path} is generated with a notice its sources lack:\n${notice}`,
    )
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
    `${upstream.name} compiles files its list lacks; run ${RECORD_LIBRARY_COMMAND} ${upstream.name}`,
  )
  const recorded = compiledSourceNotices(upstream)
  for (const path of generated.filter(hasCommentSyntax)) {
    assertGeneratedNoticesRecorded(recorded, path)
  }
}
