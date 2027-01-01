import { readdirSync, readFileSync } from "node:fs";
import { basename, join, relative } from "node:path";
import {
  fileNotices,
  hasCommentSyntax,
  noticeComments,
  readSourceText,
  type FileNotice,
} from "./compiled-notices.ts";
import type { SourceFiles } from "./input-notices.ts";

export interface LibraryBuild {
  /** The upstream source. */
  readonly sourceDir: string;
  /** Where the build writes the files it generates. */
  readonly buildDir: string;
  /** Installed headers, which every consumer compiles. */
  readonly includeDir: string;
  /** Absolute paths of the files a compiler opened. Any outside the build are ignored. */
  readonly compiled: readonly string[];
  /** Absolute paths of the files the build generates others from, under the same condition. */
  readonly inputs: readonly string[];
}

/** The files whose text ends up in an installed library or in a program that includes it. */
export interface LibrarySources extends SourceFiles {
  /** Every notice in a file the build wrote, by its path inside the build or the headers. */
  readonly generated: readonly FileNotice[];
}

function filesUnder(directory: string): string[] {
  return readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .toSorted();
}

function pathsInside(directory: string, paths: readonly string[]): string[] {
  return paths
    .filter((path) => path.startsWith(`${directory}/`))
    .map((path) => relative(directory, path));
}

/** How many names two paths share, counted from the end. */
function sharedPathEnd(left: string, right: string): number {
  const names = right.split("/").toReversed();
  const different = left
    .split("/")
    .toReversed()
    .findIndex((name, index) => name !== names[index]);
  return different < 0 ? names.length : different;
}

/**
 * The upstream file each installed header is an exact copy of, or the header itself. Identical
 * files can share a name, as Eigen's `InternalHeaderCheck.h` files do, so the one whose
 * directories match best is taken.
 */
function installedFiles(upstream: readonly string[], includeDir: string): string[] {
  const byName = Map.groupBy(upstream, (path) => basename(path));
  return filesUnder(includeDir).map((header) => {
    const bytes = readFileSync(header);
    const copies = (byName.get(basename(header)) ?? [])
      .filter((path) => readFileSync(path).equals(bytes))
      .toSorted((left, right) => sharedPathEnd(right, header) - sharedPathEnd(left, header));
    return copies[0] ?? header;
  });
}

/** Upstream files a generated one took its notice from, such as `name.h` or `name.h.in`. */
function noticeOrigins(upstream: readonly string[], { path, text }: FileNotice): string[] {
  return upstream
    .filter((candidate) => basename(candidate).startsWith(basename(path)))
    .filter(hasCommentSyntax)
    .filter((candidate) => noticeComments(candidate, readSourceText(candidate)).includes(text));
}

export function librarySources(build: LibraryBuild): LibrarySources {
  const { sourceDir, buildDir, includeDir, compiled, inputs } = build;
  const upstream = filesUnder(sourceDir);
  const shipped = new Set(compiled.concat(installedFiles(upstream, includeDir)));
  const written = new Set(Array.from(shipped).concat(inputs));
  const generated = [buildDir, includeDir].flatMap((root) =>
    fileNotices(root, pathsInside(root, Array.from(written))),
  );
  // CMake scripts can read a source without Ninja knowing, as zlib's does with `zconf.h`.
  const origins = generated.flatMap((notice) => noticeOrigins(upstream, notice));
  const read = new Set(inputs.concat(origins)).difference(shipped);
  return {
    files: pathsInside(sourceDir, Array.from(shipped)).toSorted(),
    inputs: pathsInside(sourceDir, Array.from(read)).toSorted(),
    generated,
  };
}
