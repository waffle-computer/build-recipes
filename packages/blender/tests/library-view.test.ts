import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import { afterEach, beforeEach, test } from "bun:test"
import { viewLibraries, viewOf } from "../scripts/library-view.ts"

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

/** View the libraries, each named after the first part of its store entry. */
function viewAll(...prefixes: readonly string[]): (name: string) => string {
  const views = viewLibraries(
    view,
    new Map(prefixes.map((prefix) => [basename(dirname(prefix)).replace(/-.*/, ""), prefix])),
  )
  return (name) => viewOf(views, name)
}

test("a library keeps its path and its unchanged files when its store key changes", () => {
  const first = storeEntry("png-1", { "include/png.h": "int a;", "lib/libpng.a": "one" })
  const png = viewAll(first)("png")
  const header = join(png, "include/png.h")
  const archive = join(png, "lib/libpng.a")
  age(header)
  age(archive)

  const second = storeEntry("png-2", { "include/png.h": "int a;", "lib/libpng.a": "two" })
  assert.equal(viewAll(second)("png"), png)

  assert.equal(statSync(header).mtimeMs, LONG_AGO.getTime())
  assert.equal(readFileSync(archive, "utf8"), "two")
  assert.notEqual(statSync(archive).mtimeMs, LONG_AGO.getTime())
})

test("a changed header reaches the view, at the path it had", () => {
  const before = viewAll(storeEntry("png-1", { "include/png.h": "int a;" }))("png")
  const after = viewAll(storeEntry("png-2", { "include/png.h": "int b;" }))("png")
  assert.equal(after, before)
  assert.equal(readFileSync(join(after, "include/png.h"), "utf8"), "int b;")
})

test("package files name the view, also for the libraries they link", () => {
  const zlib = storeEntry("zlib-1", { "include/zlib.h": "" })
  const png = storeEntry("png-1", {})
  storeEntry("png-1", {
    "lib/pkgconfig/png.pc": `prefix=${png}\nCflags: -I${zlib}/include\n`,
  })
  const of = viewAll(zlib, png)
  assert.equal(
    readFileSync(join(of("png"), "lib/pkgconfig/png.pc"), "utf8"),
    `prefix=${of("png")}\nCflags: -I${of("zlib")}/include\n`,
  )
})

test("a library whose file list changes moves, and the others stay", () => {
  const zlib = storeEntry("zlib-1", { "include/zlib.h": "" })
  const before = viewAll(zlib, storeEntry("png-1", { "include/png.h": "" }))
  const added = viewAll(zlib, storeEntry("png-2", { "include/png.h": "", "include/zlib.h": "" }))
  const renamed = viewAll(zlib, storeEntry("png-3", { "include/png.h": "", "include/zlib2.h": "" }))
  assert.equal(new Set([before("png"), added("png"), renamed("png")]).size, 3)
  assert.equal(added("zlib"), before("zlib"))
})

test("only the current folder of each current library is kept", () => {
  const png = storeEntry("png-1", { "include/png.h": "", "include/old.h": "" })
  viewAll(png, storeEntry("zlib-1", { "include/zlib.h": "" }))
  const after = viewAll(storeEntry("png-2", { "include/png.h": "" }))("png")
  assert.deepEqual(readdirSync(view), [basename(after)])
  assert.deepEqual(readdirSync(join(after, "include")), ["png.h"])
})

test("a folder can become a file, and a file a folder", () => {
  const folder = storeEntry("png-1", { "include/other.h/test.h": "folder" })
  const file = storeEntry("png-2", { "include/other.h": "file" })
  viewAll(folder)
  assert.equal(readFileSync(join(viewAll(file)("png"), "include/other.h"), "utf8"), "file")
  const again = viewAll(folder)("png")
  assert.equal(readFileSync(join(again, "include/other.h/test.h"), "utf8"), "folder")
  assert.deepEqual(readdirSync(view), [basename(again)])
})

/** Compile a program that returns ANSWER from <backend.h>, through ccache, and run it. */
function compileAnswer(ccache: string, of: (name: string) => string) {
  const source = join(root, "answer.c")
  const object = join(root, "answer.o")
  const program = join(root, "answer")
  const env = { ...process.env, CCACHE_DIR: join(root, "ccache"), CCACHE_CONFIGPATH: "/dev/null" }
  const includes = ["png", "zlib"].flatMap((name) => ["-isystem", join(of(name), "include")])
  const compile = ["cc", "-MD"].concat(includes, "-c", source, "-o", object)
  writeFileSync(source, "#include <backend.h>\nint main(void) { return ANSWER; }\n")
  age(source)
  execFileSync(ccache, ["--zero-stats"], { env })
  execFileSync(ccache, compile, { env })
  execFileSync("cc", [object, "-o", program])
  const stats = execFileSync(ccache, ["--print-stats"], { env, encoding: "utf8" })
  return {
    answer: spawnSync(program).status,
    directHits: Number(/^direct_cache_hit\t(\d+)$/m.exec(stats)?.[1]),
  }
}

const ccache = Bun.which("ccache")

test.skipIf(ccache === null)("ccache hits for a new key, and misses for a new first header", () => {
  assert.ok(ccache)
  const zlib = { "include/backend.h": "#define ANSWER 1\n" }
  const png = { "include/png.h": "" }
  const first = viewAll(storeEntry("png-1", png), storeEntry("zlib-1", zlib))
  assert.deepEqual(compileAnswer(ccache, first), { answer: 1, directHits: 0 })

  const rekeyed = viewAll(storeEntry("png-2", png), storeEntry("zlib-2", zlib))
  assert.deepEqual(compileAnswer(ccache, rekeyed), { answer: 1, directHits: 1 })

  const shadowed = { ...png, "include/backend.h": "#define ANSWER 2\n" }
  const added = viewAll(storeEntry("png-3", shadowed), storeEntry("zlib-3", zlib))
  assert.deepEqual(compileAnswer(ccache, added), { answer: 2, directHits: 0 })
})

test("a linked file is copied as the file it names, as libpng's two are", () => {
  const png = storeEntry("png-1", {
    "lib/libpng16.a": "archive",
    "lib/pkgconfig/libpng16.pc": "pc",
  })
  symlinkSync("libpng16.a", join(png, "lib/libpng.a"))
  symlinkSync("libpng16.pc", join(png, "lib/pkgconfig/libpng.pc"))
  const copy = viewAll(png)("png")
  assert.equal(readFileSync(join(copy, "lib/libpng.a"), "utf8"), "archive")
  assert.equal(readFileSync(join(copy, "lib/pkgconfig/libpng.pc"), "utf8"), "pc")
})

/** Other libraries would change too, so an untouched view shows that nothing was written. */
function refuses(link: string, target: string, message: RegExp): void {
  const files = { "include/png/png.h": "", "lib/libpng16.a": "" }
  const png = viewAll(storeEntry("png-1", files), storeEntry("zlib-1", { "zlib.txt": "old" }))
  const linked = storeEntry("png-2", files)
  symlinkSync(target, join(linked, link))
  assert.throws(() => viewAll(storeEntry("zlib-2", { "zlib.txt": "new" }), linked), message)
  assert.deepEqual(readdirSync(view).toSorted(), [basename(png("png")), basename(png("zlib"))])
  assert.equal(readFileSync(join(png("zlib"), "zlib.txt"), "utf8"), "old")
}

test("a linked header is refused, and the view stays as it was", () => {
  refuses(
    "include/png/alias.h",
    "png.h",
    /^AssertionError.*: png has a link in an include folder: include\/png\/alias\.h$/,
  )
})

test("a link to a folder is refused, also when it points to its own folder", () => {
  refuses("lib/current", ".", /^AssertionError.*: png links to a folder: lib\/current$/)
})

test("a link to a folder of headers is refused", () => {
  refuses("include/libpng16", "png", /: png has a link in an include folder: include\/libpng16$/)
})

test("a store path in a binary file is an error, not a silent edit", () => {
  const png = storeEntry("png-1", {})
  storeEntry("png-1", { "lib/libpng.a": `\0${png}\0` })
  assert.throws(() => viewAll(png), /in binary data/)
})
