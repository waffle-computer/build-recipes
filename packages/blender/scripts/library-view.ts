import assert from "node:assert/strict"
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join, relative } from "node:path"

/** The installed libraries by name: each one's prefix, in the store or in a view. */
export type LibraryPrefixes = ReadonlyMap<string, string>

function filesBelow(directory: string): readonly string[] {
  if (!existsSync(directory)) return []
  return readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((entry) => !entry.isDirectory())
    .map((entry) => relative(directory, join(entry.parentPath, entry.name)))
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

function syncPrefix(from: string, to: string, renames: LibraryPrefixes): void {
  const files = filesBelow(from)
  const wanted = new Set(files)
  for (const file of filesBelow(to)) if (!wanted.has(file)) rmSync(join(to, file))
  for (const file of files) {
    const path = join(from, file)
    // Reads through a link: a copy of the file it names serves the same.
    writeChanged(join(to, file), renamePrefixes(path, readFileSync(path), renames))
  }
}

/**
 * Copy every library to `<root>/<name>`, and return the copies' prefixes.
 *
 * A store entry's path holds its exact-input key, which changes with any input, such as a new
 * runtime, even when the headers stay the same. ccache hashes the paths of the headers a file
 * includes, so compiling against the store would miss for nearly every file of Blender. Here only a
 * header's content can change what ccache sees.
 */
export function viewLibraries(root: string, stored: LibraryPrefixes): LibraryPrefixes {
  const views = new Map(Array.from(stored, ([name]) => [name, join(root, name)]))
  const renames = new Map(Array.from(stored, ([name, prefix]) => [prefix, join(root, name)]))
  if (existsSync(root)) {
    const removed = readdirSync(root).filter((name) => !views.has(name))
    for (const name of removed) rmSync(join(root, name), { recursive: true })
  }
  for (const [from, to] of renames) syncPrefix(from, to, renames)
  return views
}
