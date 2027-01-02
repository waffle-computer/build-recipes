import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { runtimeBuildInputs } from "@waffle-os/runtime/tooling"
import {
  assertLowerHex64,
  assertNonEmptyString,
  assertPlainObject,
  assertPositiveSafeInt,
  parseStrictJson,
} from "../json-strict.ts"
import {
  combineComponentLicenses,
  evaluateSpdxExpression,
  LICENSE_POLICY,
} from "../program-spdx.ts"
import type { PinnedArchive, PinnedSource } from "../pinned-source.ts"
import {
  BLENDER_STATIC_LIBRARIES,
  readStaticLibraryLock,
  staticLibraryClosure,
} from "../static-libraries.ts"

const DEFAULT_REPO_ROOT = resolve(import.meta.dirname, "../..")
const LABEL = "packages/blender/sources.lock.json"
const LOCK_SCHEMA_VERSION = 2
const COMMIT = /^[0-9a-f]{40}$/
const ARCHIVE_FIELDS = ["version", "archive", "archiveSha256", "archiveBytes", "spdx"]
const SHORT_HASH_LEN = 12
const BLENDER_NOTICES_PUBLIC = "blender-NOTICES.txt"
const BLENDER_LICENSE_PATHS = [
  "blender-license-COPYING.txt",
  "blender-license-release-license-license.md.txt",
  BLENDER_NOTICES_PUBLIC,
] as const
const BLENDER_FONT_LICENSE_PATHS = [
  "blender-license-release-license-license.md.txt",
  BLENDER_NOTICES_PUBLIC,
] as const
const GPU_STACK_LOCKS = [
  "packages/wink/sources.lock.json",
  "packages/epoxy-wink/sources.lock.json",
] as const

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

export interface BlenderComponentDeclaration extends LicensedComponent {
  readonly version: string
  readonly licenseTextPaths: readonly string[]
}

/** CPython with its bundled HACL* (MIT) and expat (MIT); packages/python records the texts. */
const CPYTHON: LicensedComponent = { name: "cpython", spdx: "PSF-2.0 AND MIT" }

interface GpuStackPin {
  readonly license: string
  readonly tag?: string
  readonly revision?: string
}

interface GpuStackLock {
  readonly upstreams: Readonly<Record<string, GpuStackPin>>
}

interface SdkLock {
  readonly runtimeInputs: { readonly waylandSdkSources: string }
  readonly webgpuHeaders: {
    readonly license: string
    readonly licenseTexts: readonly { readonly sha256: string }[]
  }
  readonly waylandUpstreams: GpuStackLock["upstreams"]
}

interface PythonProvenanceLock {
  readonly tag: string
  readonly peeled_commit: string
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
  const names = Object.keys(value)
  names.sort()
  return names.map((name) => {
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

/** Single strict reader for `packages/blender/sources.lock.json`, parameterized by repository root. */
export function readBlenderLock(root: string = DEFAULT_REPO_ROOT): BlenderLock {
  const lockPath = resolve(root, LABEL)
  const blenderPackageRoot = resolve(root, "packages/blender")
  const raw = assertPlainObject(parseStrictJson(readFileSync(lockPath, "utf8")), LABEL, [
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
        file: resolve(blenderPackageRoot, patch.path),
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

function readJson<T>(path: string): T {
  return JSON.parse(readFileSync(path, "utf8")) as T
}

function gpuPinVersion(name: string, pin: GpuStackPin): string {
  if (pin.tag) return pin.tag
  assert.ok(pin.revision && pin.revision.length >= SHORT_HASH_LEN, `Missing revision for ${name}`)
  return pin.revision.slice(0, SHORT_HASH_LEN)
}

function gpuAndWaylandDeclarations(
  root: string,
  sdk: SdkLock,
): readonly BlenderComponentDeclaration[] {
  const waylandSources = readJson<Readonly<Record<string, { readonly sha256: string }>>>(
    resolve(runtimeBuildInputs().root, sdk.runtimeInputs.waylandSdkSources),
  )
  const gpu = GPU_STACK_LOCKS.flatMap((path) =>
    Object.entries(readJson<GpuStackLock>(resolve(root, path)).upstreams).map(([name, pin]) => ({
      name,
      version: gpuPinVersion(name, pin),
      spdx: pin.license,
      licenseTextPaths: [BLENDER_NOTICES_PUBLIC],
    })),
  )
  const wayland = Object.entries(sdk.waylandUpstreams).map(([name, pin]) => {
    const sourcePin = waylandSources[name]
    assert.ok(sourcePin, `Missing runtime wayland source pin for ${name}`)
    return {
      name,
      version: sourcePin.sha256.slice(0, SHORT_HASH_LEN),
      spdx: pin.license,
      licenseTextPaths: [BLENDER_NOTICES_PUBLIC],
    }
  })
  return gpu.concat(wayland)
}

/** Complete 50-component locked inventory of everything linked into or shipped with Blender. */
export function blenderComponentDeclarations(
  root: string = DEFAULT_REPO_ROOT,
): readonly BlenderComponentDeclaration[] {
  const own = readBlenderLock(root)
  const libraries = readStaticLibraryLock(root)
  const sdk = readJson<SdkLock>(resolve(root, "packages/webgpu-sdk/sources.lock.json"))
  const pythonProv = readJson<PythonProvenanceLock>(
    resolve(root, "packages/python/third-party/cpython/provenance.json"),
  )
  const webgpuHeaderDigest = sdk.webgpuHeaders.licenseTexts[0]?.sha256
  assert.ok(
    webgpuHeaderDigest,
    "packages/webgpu-sdk/sources.lock.json missing webgpuHeaders digest",
  )
  const primary: readonly BlenderComponentDeclaration[] = [
    {
      name: "blender",
      version: own.version,
      spdx: own.spdx,
      licenseTextPaths: BLENDER_LICENSE_PATHS,
    },
    {
      name: "wasi-libc",
      version: own.wasiLibc.tag,
      spdx: own.wasiLibc.spdx,
      licenseTextPaths: [BLENDER_NOTICES_PUBLIC],
    },
    {
      name: CPYTHON.name,
      version: `${pythonProv.tag}+${pythonProv.peeled_commit.slice(0, SHORT_HASH_LEN)}`,
      spdx: CPYTHON.spdx,
      licenseTextPaths: [BLENDER_NOTICES_PUBLIC],
    },
    {
      name: "webgpu-headers",
      version: webgpuHeaderDigest.slice(0, SHORT_HASH_LEN),
      spdx: sdk.webgpuHeaders.license,
      licenseTextPaths: [BLENDER_NOTICES_PUBLIC],
    },
  ]
  return primary.concat(
    own.fonts.map((font) => ({
      name: font.name,
      version: own.version,
      spdx: font.spdx,
      licenseTextPaths: BLENDER_FONT_LICENSE_PATHS,
    })),
    own.pythonPackages.map(({ name, version, spdx }) => ({
      name,
      version,
      spdx,
      licenseTextPaths: [BLENDER_NOTICES_PUBLIC],
    })),
    gpuAndWaylandDeclarations(root, sdk),
    staticLibraryClosure(libraries, BLENDER_STATIC_LIBRARIES).map((name) => ({
      name,
      version: libraries[name].version,
      spdx: libraries[name].spdx,
      licenseTextPaths: [BLENDER_NOTICES_PUBLIC],
    })),
  )
}

/** Everything linked into or shipped with Blender, with the license its own lock declares. */
export function blenderComponents(root: string = DEFAULT_REPO_ROOT): readonly LicensedComponent[] {
  return blenderComponentDeclarations(root).map(({ name, spdx }) => ({ name, spdx }))
}

export function blenderLicenseClosure(root: string = DEFAULT_REPO_ROOT) {
  const components = blenderComponents(root).map(({ name, spdx }) =>
    evaluateSpdxExpression(spdx, LICENSE_POLICY.COPYLEFT_OPT_IN, `blender upstream ${name}`, {
      upstream: name,
    }),
  )
  return combineComponentLicenses(components)
}
