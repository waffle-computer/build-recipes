import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { createDeterministicTarGz, type TarEntry } from "@waffle-os/runtime/tooling"
import {
  assertLowerHex64,
  assertNonEmptyString,
  assertPlainObject,
  parseStrictJson,
} from "../json-strict.ts"
import {
  BLENDER_RESOURCES_MOUNT_PATH,
  BLENDER_RESOURCES_PAYLOAD,
  FAMILY,
  payloadFilename,
} from "../release-schema.ts"
import { describePayloadArchive, type DescribedPayloadArchive } from "./archive.ts"

const DEFAULT_REPO_ROOT = resolve(import.meta.dirname, "../..")
const BLENDER_LOCK_RELATIVE_PATH = "packages/blender/sources.lock.json"
const FILE_MODE = 0o644

export const BLENDER_RESOURCES_FILENAME = payloadFilename(FAMILY.BLENDER, BLENDER_RESOURCES_PAYLOAD)
export const BLENDER_SITE_PACKAGES_DIR = "site-packages"
export const BLENDER_RESOURCES_ALLOWED_ROOTS = [
  "datafiles",
  "extensions",
  "scripts",
  BLENDER_SITE_PACKAGES_DIR,
] as const
const ALLOWED_ROOT_SET: ReadonlySet<string> = new Set(BLENDER_RESOURCES_ALLOWED_ROOTS)

export const BLENDER_REQUIRED_RESOURCE_MARKERS = [
  "datafiles/colormanagement/config.ocio",
  "datafiles/fonts/Inter.woff2",
  "scripts/modules/bpy/utils/__init__.py",
] as const

const FORBIDDEN_PATH_PATTERNS = [
  /\.wasm$/i,
  /-symbols\.[^/]*$/,
  /(?:^|\/)__pycache__(?:\/|$)/,
  /\.py[co]$/i,
  /(?:^|\/)_sysconfig(?:data|_vars)_[^/]*$/,
  /(?:^|\/)pybuilddir\.txt$/,
] as const

export interface PinnedWheelLicense {
  readonly packageName: string
  readonly memberPath: string
  readonly sha256: string
}

export interface VerifyBlenderResourcesOptions {
  readonly repoRoot?: string
  readonly wheelLicenses?: readonly PinnedWheelLicense[]
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex")
}

export function assertAllowedBlenderResourcePath(memberPath: string, label: string): void {
  const slash = memberPath.indexOf("/")
  assert.ok(
    slash > 0,
    `${label}: member path must lie under a Blender resource root: ${memberPath}`,
  )
  const root = memberPath.slice(0, slash)
  assert.ok(
    ALLOWED_ROOT_SET.has(root),
    `${label}: disallowed top-level root "${root}" in ${memberPath} (expected one of ${BLENDER_RESOURCES_ALLOWED_ROOTS.join(", ")})`,
  )
  for (const pattern of FORBIDDEN_PATH_PATTERNS) {
    assert.ok(!pattern.test(memberPath), `${label}: forbidden member path: ${memberPath}`)
  }
}

function assertRecord(value: unknown, label: string): Readonly<Record<string, unknown>> {
  assert.ok(
    typeof value === "object" && value !== null && !Array.isArray(value),
    `${label} must be a JSON object`,
  )
  return value as Readonly<Record<string, unknown>>
}

export function readPinnedBlenderWheelLicenses(
  repoRoot: string = DEFAULT_REPO_ROOT,
): readonly PinnedWheelLicense[] {
  const lockPath = resolve(repoRoot, BLENDER_LOCK_RELATIVE_PATH)
  const raw = assertRecord(parseStrictJson(readFileSync(lockPath, "utf8")), lockPath)
  const pythonPackages = assertRecord(raw.pythonPackages, `${lockPath}.pythonPackages`)
  const pinned: PinnedWheelLicense[] = []
  for (const name of Object.keys(pythonPackages).toSorted()) {
    const entry = assertRecord(pythonPackages[name], `${lockPath}.pythonPackages.${name}`)
    assert.ok(
      Array.isArray(entry.licenses) && entry.licenses.length > 0,
      `${lockPath}.pythonPackages.${name}.licenses must be non-empty`,
    )
    for (const [index, rawLicense] of entry.licenses.entries()) {
      const license = assertPlainObject(
        rawLicense,
        `${lockPath}.pythonPackages.${name}.licenses[${index}]`,
        ["path", "sha256"],
      )
      const relPath = assertNonEmptyString(license.path, `${name}.licenses[${index}].path`)
      const digest = assertLowerHex64(license.sha256, `${name}.licenses[${index}].sha256`)
      pinned.push({
        packageName: name,
        memberPath: `${BLENDER_SITE_PACKAGES_DIR}/${relPath}`,
        sha256: digest,
      })
    }
  }
  return pinned
}

function walkResourceDirectory(
  rootDir: string,
  relPrefix: string,
  entries: TarEntry[],
  label: string,
): void {
  const currentDir = relPrefix ? join(rootDir, relPrefix) : rootDir
  for (const dirent of readdirSync(currentDir, { withFileTypes: true }).toSorted((a, b) =>
    a.name.localeCompare(b.name),
  )) {
    const rel = relPrefix ? `${relPrefix}/${dirent.name}` : dirent.name
    assert.ok(!dirent.isSymbolicLink(), `${label}: symlink is not allowed in payload: ${rel}`)
    if (dirent.isDirectory()) {
      if (dirent.name === "__pycache__") continue
      walkResourceDirectory(rootDir, rel, entries, label)
      continue
    }
    assert.ok(dirent.isFile(), `${label}: non-regular file in payload: ${rel}`)
    if (/\.py[co]$/i.test(dirent.name)) continue
    assertAllowedBlenderResourcePath(rel, label)
    entries.push({
      path: rel,
      mode: FILE_MODE,
      bytes: readFileSync(join(rootDir, rel)),
    })
  }
}

/** Collect deterministic regular-file tar entries from a Blender resources tree (`/usr/share/blender/5.2`). */
export function collectBlenderResourceEntries(
  resourcesDir: string,
  label: string = BLENDER_RESOURCES_FILENAME,
): readonly TarEntry[] {
  const resolved = resolve(resourcesDir)
  assert.ok(existsSync(resolved), `${label}: resources directory does not exist: ${resolved}`)
  assert.ok(
    lstatSync(resolved).isDirectory(),
    `${label}: resources path must be a directory: ${resolved}`,
  )
  const entries: TarEntry[] = []
  walkResourceDirectory(resolved, "", entries, label)
  assert.ok(entries.length > 0, `${label}: resources directory contains no files: ${resolved}`)
  return entries
}

/** Verify a `blender-resources.tgz` archive: strict tar, allowed roots, markers, and wheel licenses. */
export function verifyBlenderResourcesArchive(
  archive: Uint8Array,
  label: string = BLENDER_RESOURCES_FILENAME,
  options: VerifyBlenderResourcesOptions = {},
): DescribedPayloadArchive {
  const described = describePayloadArchive(archive, label)
  for (const memberPath of described.files.keys()) {
    assertAllowedBlenderResourcePath(memberPath, label)
  }
  for (const marker of BLENDER_REQUIRED_RESOURCE_MARKERS) {
    assert.ok(described.files.has(marker), `${label}: missing required resource ${marker}`)
  }
  const wheelLicenses =
    options.wheelLicenses ?? readPinnedBlenderWheelLicenses(options.repoRoot ?? DEFAULT_REPO_ROOT)
  for (const { packageName, memberPath, sha256 } of wheelLicenses) {
    const content = described.files.get(memberPath)
    assert.ok(
      content !== undefined,
      `${label}: missing pinned wheel license for ${packageName}: ${memberPath}`,
    )
    assert.equal(
      sha256Hex(content),
      sha256,
      `${label}: wheel license digest mismatch for ${packageName}: ${memberPath}`,
    )
  }
  return described
}

/** Build and verify a deterministic `blender-resources.tgz` payload archive from a resources tree. */
export function createBlenderResourcesTarGz(
  resourcesDir: string,
  options: VerifyBlenderResourcesOptions = {},
): {
  readonly archive: Uint8Array
  readonly described: DescribedPayloadArchive
  readonly mountPath: typeof BLENDER_RESOURCES_MOUNT_PATH
} {
  const entries = collectBlenderResourceEntries(resourcesDir, BLENDER_RESOURCES_FILENAME)
  const archive = createDeterministicTarGz(entries)
  const described = verifyBlenderResourcesArchive(archive, BLENDER_RESOURCES_FILENAME, options)
  return {
    archive,
    described,
    mountPath: BLENDER_RESOURCES_MOUNT_PATH,
  }
}
