import { expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { isUpstreamArchiveFamily } from "../offline/upstream-archives.ts"
import {
  CANONICAL_FAMILIES,
  COPYLEFT_OPT_IN_FAMILIES,
  FAMILY,
  type KnownFamily,
} from "../release-schema.ts"
import {
  BLENDER_STATIC_LIBRARIES,
  FAMILY_STATIC_LIBRARIES,
  readStaticLibraryLock,
  staticLibraryClosure,
  type StaticLibrary,
} from "../static-libraries.ts"
import { downloadedSourcesForFamily } from "./downloaded-sources.ts"
import {
  appliedPatches,
  assertNoticesNameSource,
  publicBytes,
  publicFilename,
  sourceDirections,
} from "./public-notices.ts"

const TAG = "programs-v0.0.99"
const SUMS = `https://packages.waffleos.dev/v1/program-releases/${TAG}/SOURCE-SHA256SUMS`
const SOURCE = {
  repoRoot: resolve(import.meta.dirname, "../.."),
  sourceCommit: "HEAD",
  releaseTag: TAG,
}

test("released notices open with the way to the source", () => {
  const notices = Buffer.from("# Third-party notices\n")
  for (const path of ["dist/THIRD_PARTY_NOTICES.txt", "dist/rg.NOTICES.txt"]) {
    expect(publicFilename(FAMILY.BASH, path)).toBe("bash-NOTICES.txt")
    const text = Buffer.from(publicBytes(FAMILY.BASH, path, notices, SOURCE)).toString()
    expect(text).toStartWith("# Source code\n")
    expect(text).toContain("bash-source-<SHA-256>.tar.gz")
    expect(text).toContain(`\n${SUMS}\n`)
    expect(text).toEndWith("\n\n# Third-party notices\n")
  }
})

test("every other released file keeps its bytes and its name", () => {
  const wasm = Buffer.from([0, 1, 2])
  expect(publicFilename(FAMILY.BASH, "dist/bash.wasm")).toBe("bash.wasm")
  expect(publicBytes(FAMILY.BASH, "dist/bash.wasm", wasm, SOURCE)).toBe(wasm)
})

test("the notices of a changed program list the patches with a date", () => {
  expect(sourceDirections(FAMILY.DASH, SOURCE)).toMatch(
    /changed from the upstream releases by the patches below\. \d{4}-\d\d-\d\d is the day of\n.*\n- packages\/dash\/patches\/times-arguments\.patch\n/,
  )
  expect(sourceDirections(FAMILY.BASH, SOURCE)).not.toContain("changed from the upstream")
})

test("a release refuses notices without its own source and changes", () => {
  const notices = `${sourceDirections(FAMILY.DASH, SOURCE)}# Third-party notices\n`
  const otherTag = { ...SOURCE, releaseTag: "programs-v0.0.98" }
  assertNoticesNameSource(FAMILY.DASH, notices, SOURCE)
  expect(() => assertNoticesNameSource(FAMILY.DASH, notices, otherTag)).toThrow(/does not open/)
  expect(() => assertNoticesNameSource(FAMILY.DASH, "# Notices\n", SOURCE)).toThrow(/does not open/)
})

/** The patches that a package's lock lists, as paths in the repository. */
function lockedPatches(directory: string): readonly string[] {
  const path = resolve(SOURCE.repoRoot, directory, "sources.lock.json")
  const text = readFileSync(path, "utf8")
  return Array.from(
    text.matchAll(/"(patches\/[^"]+\.patch)"/g),
    (match) => `${directory}/${match[1]}`,
  )
}

test("the notices list the patches that the builds apply, and no others", () => {
  const lock = readStaticLibraryLock(SOURCE.repoRoot)
  const ofLibraries = (libraries: readonly StaticLibrary[]) =>
    staticLibraryClosure(lock, libraries).flatMap((name) =>
      lock[name].patches.map((patch) => `packages/static-libs/libraries/${name}/${patch.path}`),
    )
  const expected = new Map<KnownFamily, readonly string[]>([
    [
      FAMILY.PYTHON,
      ofLibraries(FAMILY_STATIC_LIBRARIES[FAMILY.PYTHON] ?? []).concat(
        "packages/python/patches/cpython-wasi-subprocess.patch",
      ),
    ],
    [
      FAMILY.BLENDER,
      ["blender", "epoxy-wink", "wink"]
        .flatMap((name) => lockedPatches(`packages/${name}`))
        .concat(
          ofLibraries(BLENDER_STATIC_LIBRARIES),
          "packages/python/patches/cpython-wasip1-threads-configure.patch",
          "packages/python/patches/cpython-expat-namespace.patch",
        ),
    ],
  ])
  for (const [family, patches] of expected) {
    expect(appliedPatches(family, SOURCE).toSorted()).toEqual(patches.toSorted())
  }
  const coreutils = appliedPatches(FAMILY.COREUTILS, SOURCE)
  expect(coreutils.filter((path) => path.includes("findutils"))).toEqual([])
})

/** Whether a family's own build gets source from elsewhere: with `fetch`, or as a Git crate. */
function buildDownloads(family: KnownFamily): boolean {
  const list = [
    "ls-files",
    "-z",
    `packages/${family}/scripts/*.ts`,
    `packages/${family}/*Cargo.toml`,
  ]
  const files = execFileSync("git", list, { cwd: SOURCE.repoRoot, encoding: "utf8" })
    .split("\0")
    .filter(Boolean)
  const some = (suffix: string, text: string) =>
    files
      .filter((path) => path.endsWith(suffix))
      .some((path) => readFileSync(resolve(SOURCE.repoRoot, path), "utf8").includes(text))
  // A family with upstream archives takes those first.
  if (some("Cargo.toml", 'git = "')) return true
  return !isUpstreamArchiveFamily(family) && some(".ts", "fetch(")
}

test("the notices promise the upstream source only where the archive has it", () => {
  for (const family of CANONICAL_FAMILIES) {
    const downloads = downloadedSourcesForFamily(family, SOURCE.repoRoot)
    const text = sourceDirections(family, SOURCE)
    expect({ family, whole: text.includes("It has the source of the programs") }).toEqual({
      family,
      whole: downloads.length === 0,
    })
    for (const source of downloads) expect(text).toContain(`\n- ${source}\n`)
    expect({ family, downloads: downloads.length > 0 }).toEqual({
      family,
      downloads: buildDownloads(family),
    })
  }
})

test("the archive of every copyleft program has its source", () => {
  for (const family of COPYLEFT_OPT_IN_FAMILIES) {
    expect(downloadedSourcesForFamily(family, SOURCE.repoRoot)).toEqual([])
    expect({ family, inside: isUpstreamArchiveFamily(family) }).toEqual({ family, inside: true })
  }
})
