import { readdirSync, readFileSync } from "node:fs"
import { basename, join, relative } from "node:path"
import {
  fileNotices,
  hasCommentSyntax,
  noticeComments,
  readSourceText,
  type FileNotice,
} from "./compiled-notices.ts"

export interface LibraryBuild {
  /** The upstream source. */
  readonly sourceDir: string
  /** Where the build writes the files it generates. */
  readonly buildDir: string
  /** Installed headers, which every consumer compiles. */
  readonly includeDir: string
  /** Absolute paths of the files the library was built from. Any outside the build are ignored. */
  readonly compiled: readonly string[]
}

/** The files whose text ends up in an installed library or in a program that includes it. */
export interface LibrarySources {
  /** Paths inside the upstream source. */
  readonly files: readonly string[]
  /** Every notice in a file the build wrote, by its path inside the build or the headers. */
  readonly generated: readonly FileNotice[]
}

function filesUnder(directory: string): string[] {
  return readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
}

function pathsInside(directory: string, paths: readonly string[]): string[] {
  return paths
    .filter((path) => path.startsWith(`${directory}/`))
    .map((path) => relative(directory, path))
}

/** The upstream file each installed header is an exact copy of, or the header itself. */
function installedFiles(upstream: readonly string[], includeDir: string): string[] {
  const byName = Map.groupBy(upstream, (path) => basename(path))
  return filesUnder(includeDir).map((header) => {
    const bytes = readFileSync(header)
    const candidates = byName.get(basename(header)) ?? []
    return candidates.find((path) => readFileSync(path).equals(bytes)) ?? header
  })
}

/** Upstream files a generated one took its notice from, such as `name.h` or `name.h.in`. */
function noticeOrigins(upstream: readonly string[], { path, text }: FileNotice): string[] {
  return upstream
    .filter((candidate) => basename(candidate).startsWith(basename(path)))
    .filter(hasCommentSyntax)
    .filter((candidate) => noticeComments(candidate, readSourceText(candidate)).includes(text))
}

export function librarySources(build: LibraryBuild): LibrarySources {
  const { sourceDir, buildDir, includeDir, compiled } = build
  const upstream = filesUnder(sourceDir)
  const read = new Set(compiled.concat(installedFiles(upstream, includeDir)))
  const inSource = pathsInside(sourceDir, Array.from(read))
  const written = Array.from(read).filter((path) => !path.startsWith(`${sourceDir}/`))
  const generated = [buildDir, includeDir].flatMap((root) =>
    fileNotices(root, pathsInside(root, written)),
  )
  // CMake scripts can read a source without Ninja knowing, as zlib's does with `zconf.h`.
  const origins = generated.flatMap((notice) => noticeOrigins(upstream, notice))
  const files = new Set(inSource.concat(pathsInside(sourceDir, origins)))
  return { files: Array.from(files).toSorted(), generated }
}
