import { afterEach, beforeEach, expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { sha256Hex } from "../runtime-bootstrap.ts"
import {
  archivedCargoHome,
  assertCratesKept,
  crateArchiveEntries,
  keepCrateArchives,
} from "./crate-archives.ts"

const REGISTRY = "registry+https://github.com/rust-lang/crates.io-index"
/** Compiles two empty crates. The cap only stops a hang. */
const CARGO_TIMEOUT_MS = 120_000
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

function write(path: string, text: string) {
  mkdirSync(dirname(join(root, path)), { recursive: true })
  writeFileSync(join(root, path), text)
}

/** Publishes a crate into Cargo's cache and returns the lockfile's entry for it. */
function crate(name: string, version: string, manifest = "", sha256?: string): string {
  const identity = `${name}-${version}`
  const about = `[package]\nname = "${name}"\nversion = "${version}"\nedition = "2021"\n`
  write(`${identity}/Cargo.toml`, `${about}${manifest}`)
  write(`${identity}/src/lib.rs`, "")
  const archive = join(root, "cargo/registry/cache/index", `${identity}.crate`)
  execFileSync("tar", ["-czf", archive, "-C", root, identity])
  const checksum = sha256 ?? sha256Hex(readFileSync(archive))
  return `[[package]]\nname = "${name}"\nversion = "${version}"\nsource = "${REGISTRY}"\nchecksum = "${checksum}"\n`
}

const kept = () => join(root, "archive/crates")

function keep(...locked: readonly string[]) {
  const lockfiles = locked.map((text, index) => {
    write(`${index}.lock`, `version = 4\n\n${text}`)
    return join(root, `${index}.lock`)
  })
  keepCrateArchives(lockfiles, kept())
  return crateArchiveEntries(kept())
}

test("a source archive is a registry with every locked crate as it was published", () => {
  const manifest = `links = "z"
[features]
default = ["dep:one"]
[dependencies.one]
version = "1"
optional = true
[target."cfg(unix)".build-dependencies.alias]
version = "2.1"
package = "two"
features = ["x"]
default-features = false
[dev-dependencies.old]
version = "3"
default_features = false`
  const both = crate("abc", "1.0.0")
  const entries = keep([both, crate("changed", "0.3.1", manifest)].join("\n"), both)
  expect(entries.map(({ path }) => path).toSorted()).toEqual([
    "crates/abc-1.0.0.crate",
    "crates/changed-0.3.1.crate",
    "crates/index/3/a/abc",
    "crates/index/ch/an/changed",
  ])
  const index = entries.find(({ path }) => path.endsWith("/changed"))!
  const common = { features: [], optional: true, default_features: true, target: null }
  expect(JSON.parse(Buffer.from(index.bytes).toString())).toMatchObject({
    name: "changed",
    vers: "0.3.1",
    links: "z",
    features2: { default: ["dep:one"] },
    deps: [
      { ...common, name: "one", req: "1", kind: "normal" },
      { name: "old", req: "3", default_features: false, target: null, kind: "dev" },
      {
        name: "alias",
        package: "two",
        req: "2.1",
        features: ["x"],
        optional: false,
        default_features: false,
        target: "cfg(unix)",
        kind: "build",
      },
    ],
  })
})

test("a crate that differs from its lockfile, or isn't there, is refused", () => {
  const entry = crate("plain", "1.0.0")
  const other = crate("plain", "1.0.0", "", "0".repeat(64))
  expect(() => keep(other)).toThrow(/Checksum of plain-1\.0\.0\.crate/)
  expect(() => keep(entry, other)).toThrow(/The lockfiles disagree about plain-1\.0\.0/)
  expect(() => keep(entry.replace("1.0.0", "1.0.1"))).toThrow(/has not downloaded plain-1\.0\.1/)
})

test("a version that only the Rust SDK names needs its archive too", () => {
  const crateOf = (name: string, version: string) => ({
    id: `${name}@${version}`,
    name,
    version,
    manifest_path: "",
  })
  const metadata = {
    packages: [
      crateOf("program", "1.0.0"),
      crateOf("changed", "0.3.1+waffle.5beb66"),
      crateOf("libc", "0.2.191"),
    ],
    workspace_members: ["program@1.0.0"],
  }
  const program = [crate("changed", "0.3.1"), crate("libc", "0.2.186")].join("\n")
  keep(program)
  expect(() => assertCratesKept(metadata, kept())).toThrow(/libc-0\.2\.191\.crate/)
  keep(program, crate("libc", "0.2.191"))
  assertCratesKept(metadata, kept())
})

test(
  "Cargo builds from the archive alone, and fails when a crate is missing",
  () => {
    const inner = crate("inner", "1.0.0")
    const tested = '[features]\ntested = ["helper/more"]\n[dev-dependencies]\nhelper = "1"\n'
    const outer = crate("outer", "1.0.0", `[dependencies]\ninner = "1"\n${tested}`)
    const lock = `${outer}dependencies = ["inner"]\n`
    const own = '[[package]]\nname = "program"\nversion = "0.1.0"\ndependencies = ["outer"]\n'
    keep([inner, lock].join("\n"))
    write(
      "program/Cargo.toml",
      '[package]\nname = "program"\nversion = "0.1.0"\n[dependencies]\nouter = "1"\n[workspace]\n',
    )
    write("program/src/main.rs", "fn main() {}\n")
    write("program/Cargo.lock", `version = 4\n\n${[inner, lock, own].join("\n")}`)
    const build = (name: string) => {
      const home = archivedCargoHome(join(root, "archive"), join(root, name))
      execFileSync("cargo", ["build", "--offline", "--locked"], {
        cwd: join(root, "program"),
        env: { ...process.env, CARGO_HOME: home, CARGO_TARGET_DIR: join(root, name, "target") },
        stdio: "pipe",
        encoding: "utf8",
      })
    }
    build("complete")
    rmSync(join(kept(), "inner-1.0.0.crate"))
    expect(() => build("incomplete")).toThrow(/inner-1\.0\.0\.crate/)
    rmSync(kept(), { recursive: true })
    expect(() => build("nothing")).toThrow(/local registry/)
  },
  CARGO_TIMEOUT_MS,
)

test("a family without such a folder adds nothing", () => {
  expect(crateArchiveEntries(undefined)).toEqual([])
})
