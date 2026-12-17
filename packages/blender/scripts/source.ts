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
import {
  extractPinnedSource,
  pinnedSourceIdentity,
  type PinnedSource,
} from "../../../tools/pinned-source.ts"
import { sha256Hex } from "../../../tools/runtime-bootstrap.ts"

export const packageRoot = resolve(import.meta.dirname, "..")
export const repoRoot = resolve(packageRoot, "../..")
/**
 * Holds the source and the build tree. Generators run as threaded Wasm programs, which get one
 * read-write directory, so everything they read and write lives under it.
 */
export const workRoot = resolve(packageRoot, ".build")
const LOCK_PATH = resolve(packageRoot, "sources.lock.json")
const LOCK_SCHEMA_VERSION = 2
const IDENTITY_LENGTH = 16

/** Patch directories, by what a patch changes. */
export const PATCH_CATEGORIES = ["build", "wasi", "ghost", "blendfile", "python", "gpu"] as const

export interface PinnedFile {
  readonly path: string
  readonly sha256: string
}

export interface BlenderLock {
  readonly version: string
  readonly source: PinnedSource
  /** License texts in the archive; `licenses/` holds a tracked copy of each. */
  readonly licenses: readonly PinnedFile[]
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

export function readBlenderLock(): BlenderLock {
  const label = "packages/blender/sources.lock.json"
  const raw = assertPlainObject(parseStrictJson(readFileSync(LOCK_PATH, "utf8")), label, [
    "schemaVersion",
    "upstream",
    "patches",
    "wasiLibc",
    "spdxClosure",
    "adaptation",
  ])
  assert.equal(raw.schemaVersion, LOCK_SCHEMA_VERSION, `${label} schemaVersion`)
  const upstream = assertPlainObject(raw.upstream, `${label} upstream`, ["blender"])
  const pin = assertPlainObject(upstream.blender, `${label} upstream.blender`, [
    "name",
    "version",
    "repository",
    "tag",
    "archive",
    "archiveSha256",
    "archiveBytes",
    "spdx",
    "licenses",
  ])
  const patches = parseFiles(raw.patches, `${label} patches`)
  return {
    version: assertNonEmptyString(pin.version, `${label} version`),
    source: {
      archive: {
        label: "blender",
        url: assertNonEmptyString(pin.archive, `${label} archive`),
        sha256: assertLowerHex64(pin.archiveSha256, `${label} archiveSha256`),
        bytes: assertPositiveSafeInt(pin.archiveBytes, `${label} archiveBytes`),
      },
      patches: patches.map((patch) => ({
        file: resolve(packageRoot, patch.path),
        sha256: patch.sha256,
      })),
    },
    licenses: parseFiles(pin.licenses, `${label} licenses`),
  }
}

export function trackedLicensePath(license: PinnedFile): string {
  return resolve(packageRoot, "licenses", `${license.path.replaceAll("/", "-")}.txt`)
}

function verifyLicenses(licenses: readonly PinnedFile[], tree: string): void {
  for (const license of licenses) {
    for (const path of [resolve(tree, license.path), trackedLicensePath(license)]) {
      assert.equal(sha256Hex(readFileSync(path)), license.sha256, `${path} differs from the lock`)
    }
  }
}

/** The pinned Blender source, patched and license-checked. */
export async function prepareBlenderSource(env: NodeJS.ProcessEnv = process.env): Promise<string> {
  const lock = readBlenderLock()
  const identity = pinnedSourceIdentity(lock.source).slice(0, IDENTITY_LENGTH)
  const directory = resolve(workRoot, `source-${identity}`)
  return extractPinnedSource(
    lock.source,
    directory,
    (tree) => verifyLicenses(lock.licenses, tree),
    env,
  )
}
