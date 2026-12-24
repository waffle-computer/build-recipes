import assert from "node:assert/strict"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { afterEach, beforeEach, test } from "bun:test"
import { viewLibraries } from "../scripts/library-view.ts"

const LONG_AGO = new Date("2020-01-01T00:00:00Z")

let root: string
let view: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "library-view-"))
  view = join(root, "view")
})

afterEach(() => rmSync(root, { recursive: true, force: true }))

/** A store entry, as a library key names it. */
function storeEntry(entry: string, files: Readonly<Record<string, string>>): string {
  const prefix = join(root, "store", entry, "prefix")
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(dirname(join(prefix, file)), { recursive: true })
    writeFileSync(join(prefix, file), content)
  }
  return prefix
}

function age(path: string): void {
  utimesSync(path, LONG_AGO, LONG_AGO)
}

test("a library keeps its path and its unchanged files when its store key changes", () => {
  const header = join(view, "png/include/png.h")
  const archive = join(view, "png/lib/libpng.a")
  const first = storeEntry("png-1", { "include/png.h": "int a;", "lib/libpng.a": "one" })
  assert.equal(viewLibraries(view, new Map([["png", first]])).get("png"), join(view, "png"))
  age(header)
  age(archive)

  const second = storeEntry("png-2", { "include/png.h": "int a;", "lib/libpng.a": "two" })
  assert.equal(viewLibraries(view, new Map([["png", second]])).get("png"), join(view, "png"))

  assert.equal(statSync(header).mtimeMs, LONG_AGO.getTime())
  assert.equal(readFileSync(archive, "utf8"), "two")
  assert.notEqual(statSync(archive).mtimeMs, LONG_AGO.getTime())
})

test("a changed header reaches the view", () => {
  const header = join(view, "png/include/png.h")
  viewLibraries(view, new Map([["png", storeEntry("png-1", { "include/png.h": "int a;" })]]))
  viewLibraries(view, new Map([["png", storeEntry("png-2", { "include/png.h": "int b;" })]]))
  assert.equal(readFileSync(header, "utf8"), "int b;")
})

test("package files name the view, also for the libraries they link", () => {
  const zlib = storeEntry("zlib-1", { "include/zlib.h": "" })
  const png = storeEntry("png-1", {})
  const files = { "lib/pkgconfig/png.pc": `prefix=${png}\nCflags: -I${zlib}/include\n` }
  storeEntry("png-1", files)
  viewLibraries(
    view,
    new Map([
      ["zlib", zlib],
      ["png", png],
    ]),
  )
  assert.equal(
    readFileSync(join(view, "png/lib/pkgconfig/png.pc"), "utf8"),
    `prefix=${view}/png\nCflags: -I${view}/zlib/include\n`,
  )
})

test("files and libraries that are gone leave the view", () => {
  const png = storeEntry("png-1", { "include/png.h": "", "include/old.h": "" })
  const zlib = storeEntry("zlib-1", { "include/zlib.h": "" })
  viewLibraries(
    view,
    new Map([
      ["png", png],
      ["zlib", zlib],
    ]),
  )
  viewLibraries(view, new Map([["png", storeEntry("png-2", { "include/png.h": "" })]]))
  assert.ok(existsSync(join(view, "png/include/png.h")))
  assert.ok(!existsSync(join(view, "png/include/old.h")))
  assert.ok(!existsSync(join(view, "zlib")))
})

test("a linked file is copied as the file it names", () => {
  const png = storeEntry("png-1", { "lib/libpng16.a": "archive" })
  symlinkSync("libpng16.a", join(png, "lib/libpng.a"))
  viewLibraries(view, new Map([["png", png]]))
  assert.equal(readFileSync(join(view, "png/lib/libpng.a"), "utf8"), "archive")
})

test("a store path in a binary file is an error, not a silent edit", () => {
  const png = storeEntry("png-1", {})
  storeEntry("png-1", { "lib/libpng.a": `\0${png}\0` })
  assert.throws(() => viewLibraries(view, new Map([["png", png]])), /in binary data/)
})
