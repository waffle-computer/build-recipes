import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
  type Dirent,
} from "node:fs"
import { dirname, join, relative, sep } from "node:path"

/** The installed libraries by name: each one's prefix, in the store or in a view. */
export type LibraryPrefixes = ReadonlyMap<string, string>

const FILE_LIST_DIGEST_LENGTH = 12
const INCLUDE_FOLDER = "include"

/** Every file and link below a folder. Links to folders are listed, not followed. */
function entriesBelow(directory: string): readonly Dirent[] {
  if (!existsSync(directory)) return []
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? entriesBelow(join(directory, entry.name)) : [entry],
  )
}

function pathBelow(directory: string, entry: Dirent): string {
  return relative(directory, join(entry.parentPath, entry.name))
}

function filesBelow(directory: string): readonly string[] {
  return entriesBelow(directory).map((entry) => pathBelow(directory, entry))
}

/**
 * Refuse the links that a copy can't stand in for. A copy of a linked header is a second file to
 * `#pragma once`, and ccache doesn't see the change. A link to a folder has no content to copy.
 */
function assertCopyable(name: string, prefix: string): void {
  for (const entry of entriesBelow(prefix)) {
    if (!entry.isSymbolicLink()) continue
    const path = pathBelow(prefix, entry)
    const inInclude = dirname(path).split(sep).includes(INCLUDE_FOLDER)
    assert.ok(!inInclude, `${name} has a link in an include folder: ${path}`)
    assert.ok(!statSync(join(prefix, path)).isDirectory(), `${name} links to a folder: ${path}`)
  }
}

/**
 * The name of a library's folder. It changes with the list of the library's files, and so do the
 * compile commands that search it. ccache and Ninja only know the headers that a file has read.
 * Neither notices a new header that the compiler would now find before one of those.
 */
function viewName(name: string, files: readonly string[]): string {
  const digest = createHash("sha256").update(files.toSorted().join("\0")).digest("hex")
  return `${name}-${digest.slice(0, FILE_LIST_DIGEST_LENGTH)}`
}

export function viewOf(views: LibraryPrefixes, name: string): string {
  const view = views.get(name)
  assert.ok(view, `${name} has no view`)
  return view
}

/** pkg-config and CMake files name the prefix they were installed to, and those they link. */
function renamePrefixes(path: string, bytes: Buffer, renames: LibraryPrefixes): Buffer {
  const named = Array.from(renames).filter(([from]) => bytes.includes(from))
  if (named.length === 0) return bytes
  assert.ok(!bytes.includes(0), `${path} names a library's store entry in binary data`)
  const text = named.reduce(
    (content, [from, to]) => content.replaceAll(from, to),
    bytes.toString("utf8"),
  )
  return Buffer.from(text)
}

/** Ninja compares file times, so a file with the same content keeps its own. */
function writeChanged(path: string, bytes: Buffer): void {
  if (existsSync(path) && readFileSync(path).equals(bytes)) return
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, bytes)
}

/** The folder's name says which files it holds, so none is left over from another build. */
function syncPrefix(from: string, to: string, renames: LibraryPrefixes): void {
  for (const file of filesBelow(from)) {
    const path = join(from, file)
    // Reads through a link: a copy of the file it names serves the same.
    writeChanged(join(to, file), renamePrefixes(path, readFileSync(path), renames))
  }
}

/**
 * Copy every library to `<root>/<name>-<digest of its file list>`, and return the copies' prefixes.
 *
 * A store entry's path holds its exact-input key, which changes with any input, such as a new
 * runtime, even when the headers stay the same. ccache hashes the paths of the headers a file
 * includes, so compiling against the store would miss for nearly every file of Blender. Here only the
 * files of a library, by name or content, can change what ccache sees.
 */
export function viewLibraries(root: string, stored: LibraryPrefixes): LibraryPrefixes {
  for (const [name, prefix] of stored) assertCopyable(name, prefix)
  const views = new Map(
    Array.from(stored, ([name, prefix]) => [name, join(root, viewName(name, filesBelow(prefix)))]),
  )
  const kept = new Set(views.values())
  const present = existsSync(root) ? readdirSync(root).map((name) => join(root, name)) : []
  for (const path of present) if (!kept.has(path)) rmSync(path, { recursive: true })

  const renames = new Map(Array.from(stored, ([name, prefix]) => [prefix, viewOf(views, name)]))
  for (const [from, to] of renames) syncPrefix(from, to, renames)
  return views
}
