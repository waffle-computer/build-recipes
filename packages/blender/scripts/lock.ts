import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import {
  assertLowerHex64,
  assertNonEmptyString,
  assertPlainObject,
  assertPositiveSafeInt,
  parseStrictJson,
} from "../../../tools/json-strict.ts"
import type { PinnedArchive, PinnedSource } from "../../../tools/pinned-source.ts"

export const packageRoot = resolve(import.meta.dirname, "..")
export const repoRoot = resolve(packageRoot, "../..")
/**
 * Holds the source, the build tree, the installed program and the test data. Programs that run on
 * Waffle see it at its host path, so build rules and upstream's test commands need no rewriting.
 */
export const workRoot = resolve(packageRoot, ".build")
const LABEL = "packages/blender/sources.lock.json"
const LOCK_PATH = resolve(repoRoot, LABEL)
const LOCK_SCHEMA_VERSION = 2
const COMMIT = /^[0-9a-f]{40}$/
const ARCHIVE_FIELDS = ["version", "archive", "archiveSha256", "archiveBytes", "spdx"]

export interface PinnedFile {
  readonly path: string
  readonly sha256: string
}

export interface LicensedComponent {
  readonly name: string
  readonly spdx: string
}

/** A pure-Python wheel Blender's own scripts import. */
export interface PythonPackage {
  readonly name: string
  readonly version: string
  readonly licenses: readonly PinnedFile[]
  readonly spdx: string
  readonly archive: PinnedArchive
}

/** Upstream's regression-test files: a directory of its repository at one commit. */
export interface TestDataPin {
  readonly repository: string
  readonly commit: string
  readonly path: string
}

export interface BlenderLock {
  readonly version: string
  readonly source: PinnedSource
  readonly spdx: string
  /** Font families shipped in datafiles/fonts and credited in release/license/license.md. */
  readonly fonts: readonly LicensedComponent[]
  readonly wasiLibc: { readonly tag: string; readonly spdx: string }
  readonly spdxClosure: string
  /** License texts in the archive; `licenses/` holds a tracked copy of each. */
  readonly licenses: readonly PinnedFile[]
  readonly pythonPackages: readonly PythonPackage[]
  readonly testData: TestDataPin
  /** The official Linux build of the same version, which tests exchange files with. */
  readonly desktopBuild: PinnedArchive
}

function parseFonts(value: unknown): readonly LicensedComponent[] {
  assert.ok(Array.isArray(value) && value.length > 0, `${LABEL} fonts is empty`)
  const names = new Set<string>()
  return value.map((entry, index) => {
    const label = `${LABEL} fonts[${index}]`
    const font = assertPlainObject(entry, label, ["name", "spdx"])
    const name = assertNonEmptyString(font.name, `${label} name`)
    assert.ok(!names.has(name), `${label} duplicates ${name}`)
    names.add(name)
    return { name, spdx: assertNonEmptyString(font.spdx, `${label} spdx`) }
  })
}

function parseFiles(value: unknown, label: string): readonly PinnedFile[] {
  assert.ok(Array.isArray(value) && value.length > 0, `${label} is empty`)
  return value.map((entry, index) => {
    const record = assertPlainObject(entry, `${label}[${index}]`, ["path", "sha256"])
    return {
      path: assertNonEmptyString(record.path, `${label}[${index}].path`),
      sha256: assertLowerHex64(record.sha256, `${label}[${index}].sha256`),
    }
  })
}

function parseArchive(
  pin: Readonly<Record<string, unknown>>,
  name: string,
  label: string,
): PinnedArchive {
  return {
    label: name,
    url: assertNonEmptyString(pin.archive, `${label} archive`),
    sha256: assertLowerHex64(pin.archiveSha256, `${label} archiveSha256`),
    bytes: assertPositiveSafeInt(pin.archiveBytes, `${label} archiveBytes`),
  }
}

function parsePythonPackages(value: unknown): readonly PythonPackage[] {
  assert.ok(value !== null && typeof value === "object", `${LABEL} pythonPackages`)
  return Object.keys(value)
    .toSorted()
    .map((name) => {
      const entry = (value as Record<string, unknown>)[name]
      const label = `${LABEL} pythonPackages.${name}`
      const pin = assertPlainObject(entry, label, ARCHIVE_FIELDS.concat("licenses"))
      const archive = parseArchive(pin, name, label)
      const version = assertNonEmptyString(pin.version, `${label} version`)
      const licenses = parseFiles(pin.licenses, `${label} licenses`)
      const directory = `${name.replaceAll("-", "_")}-${version}.dist-info/`
      for (const { path } of licenses) {
        assert.ok(
          path.startsWith(directory) && !path.split("/").includes(".."),
          `${label} license path: ${path}`,
        )
      }
      return {
        name,
        version,
        licenses,
        spdx: assertNonEmptyString(pin.spdx, `${label} spdx`),
        archive,
      }
    })
}

function parseTestData(value: unknown): TestDataPin {
  const label = `${LABEL} testData`
  const pin = assertPlainObject(value, label, ["repository", "commit", "path"])
  const commit = assertNonEmptyString(pin.commit, `${label} commit`)
  assert.match(commit, COMMIT, `${label} commit must be a full commit hash`)
  return {
    repository: assertNonEmptyString(pin.repository, `${label} repository`),
    commit,
    path: assertNonEmptyString(pin.path, `${label} path`),
  }
}

function parseDesktopBuild(value: unknown, version: string): PinnedArchive {
  const label = `${LABEL} desktopBuild`
  const pin = assertPlainObject(value, label, [
    "version",
    "archive",
    "archiveSha256",
    "archiveBytes",
  ])
  assert.equal(pin.version, version, `${label} version`)
  return parseArchive(pin, "blender-desktop", label)
}

export function readBlenderLock(): BlenderLock {
  const raw = assertPlainObject(parseStrictJson(readFileSync(LOCK_PATH, "utf8")), LABEL, [
    "schemaVersion",
    "upstream",
    "pythonPackages",
    "graphicsArchiveBytes",
    "testData",
    "desktopBuild",
    "patches",
    "wasiLibc",
    "spdxClosure",
    "adaptation",
  ])
  assert.equal(raw.schemaVersion, LOCK_SCHEMA_VERSION, `${LABEL} schemaVersion`)
  const upstream = assertPlainObject(raw.upstream, `${LABEL} upstream`, ["blender"])
  const pin = assertPlainObject(
    upstream.blender,
    `${LABEL} upstream.blender`,
    ARCHIVE_FIELDS.concat("name", "repository", "tag", "licenses", "fonts"),
  )
  const libc = assertPlainObject(raw.wasiLibc, `${LABEL} wasiLibc`, ["tag", "spdx"])
  const patches = parseFiles(raw.patches, `${LABEL} patches`)
  const version = assertNonEmptyString(pin.version, `${LABEL} version`)
  return {
    version,
    source: {
      archive: parseArchive(pin, "blender", LABEL),
      patches: patches.map((patch) => ({
        file: resolve(packageRoot, patch.path),
        sha256: patch.sha256,
      })),
    },
    spdx: assertNonEmptyString(pin.spdx, `${LABEL} upstream.blender.spdx`),
    fonts: parseFonts(pin.fonts),
    wasiLibc: {
      tag: assertNonEmptyString(libc.tag, `${LABEL} wasiLibc.tag`),
      spdx: assertNonEmptyString(libc.spdx, `${LABEL} wasiLibc.spdx`),
    },
    spdxClosure: assertNonEmptyString(raw.spdxClosure, `${LABEL} spdxClosure`),
    licenses: parseFiles(pin.licenses, `${LABEL} licenses`),
    pythonPackages: parsePythonPackages(raw.pythonPackages),
    testData: parseTestData(raw.testData),
    desktopBuild: parseDesktopBuild(raw.desktopBuild, version),
  }
}
