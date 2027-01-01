import { afterEach, beforeEach, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { sha256Hex } from "../runtime-bootstrap.ts"
import { crateArchiveEntries, keepCrateArchives } from "./crate-archives.ts"

const REGISTRY = "registry+https://github.com/rust-lang/crates.io-index"
const usualHome = process.env.CARGO_HOME
let root = ""

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "crate-archives-"))
  process.env.CARGO_HOME = join(root, "cargo")
  mkdirSync(join(root, "cargo/registry/cache/index"), { recursive: true })
})

afterEach(() => {
  if (usualHome === undefined) delete process.env.CARGO_HOME
  else process.env.CARGO_HOME = usualHome
  rmSync(root, { recursive: true, force: true })
})

/** Puts an archive into Cargo's cache and returns the lockfile's entry for `locked`. */
function crate(name: string, version: string, locked = `${name} ${version}`): string {
  const archive = join(root, "cargo/registry/cache/index", `${name}-${version}.crate`)
  writeFileSync(archive, `${name} ${version}`)
  const checksum = sha256Hex(Buffer.from(locked))
  return `[[package]]\nname = "${name}"\nversion = "${version}"\nsource = "${REGISTRY}"\nchecksum = "${checksum}"\n`
}

function keep(locked: readonly string[], packages: Parameters<typeof keepCrateArchives>[0]) {
  const lockfiles = locked.map((text, index) => {
    const file = join(root, `${index}.lock`)
    writeFileSync(file, `version = 4\n\n${text}`)
    return file
  })
  keepCrateArchives(packages, lockfiles, join(root, "kept"))
  return crateArchiveEntries(join(root, "kept")).map(({ path }) => path)
}

const program = { name: "program", version: "1.0.0", source: null }
const plain = { name: "plain", version: "1.0.0", source: REGISTRY }
const changed = { name: "changed", version: "0.3.1+waffle.5beb66", source: null }

test("a source archive gets each crate as it was published", () => {
  const locks = [crate("plain", "1.0.0"), crate("changed", "0.3.1")]
  const paths = keep(locks, { packages: [program, plain, changed] })
  expect(paths.toSorted()).toEqual(["crates/changed-0.3.1.crate", "crates/plain-1.0.0.crate"])
  expect(keep(locks, { packages: [program, plain] })).toEqual(["crates/plain-1.0.0.crate"])
})

test("a crate that differs from its lockfile, or isn't there, is refused", () => {
  const other = crate("plain", "1.0.0", "other bytes")
  expect(() => keep([other], { packages: [plain] })).toThrow(/Checksum of plain-1\.0\.0\.crate/)
  expect(() => keep([""], { packages: [plain] })).toThrow(/Checksum of plain-1\.0\.0\.crate/)
  expect(() => keep([""], { packages: [changed] })).toThrow(/has not downloaded changed-0\.3\.1/)
})

test("a family without such a folder adds nothing", () => {
  expect(crateArchiveEntries(undefined)).toEqual([])
})
