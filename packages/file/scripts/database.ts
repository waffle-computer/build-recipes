import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { sha256Hex } from "../../../tools/runtime-bootstrap.ts"
import { configure } from "./configure.ts"
import { database } from "./source.ts"

/**
 * Compiles upstream's whole database with a `file` of the same source for the machine that builds. The hash holds for
 * glibc, whose `qsort` keeps the order of entries that upstream's comparison calls equal.
 */
export function compileDatabase(source: string): Buffer {
  const build = mkdtempSync(join(tmpdir(), "file-host-"))
  try {
    const make = configure(source, build, ["--disable-zlib", "--disable-bzlib"], process.env)
    make("src", ["magic.h", "file"])
    make("magic", ["magic.mgc"])
    const bytes = readFileSync(join(build, "magic/magic.mgc"))
    assert.deepEqual({ sha256: sha256Hex(bytes), bytes: bytes.length }, database, "magic.mgc")
    return bytes
  } finally {
    rmSync(build, { recursive: true, force: true })
  }
}
