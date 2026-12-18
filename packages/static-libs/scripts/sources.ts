import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { noticeBytes } from "../../../tools/notices/source-notices.ts"
import {
  extractPinnedSource,
  pinnedSourceIdentity,
  readPinnedArchive,
  type PinnedSource,
} from "../../../tools/pinned-source.ts"
import {
  STATIC_LIBS_ARCHIVE_SOURCE,
  trackedLicensePath,
  type StaticLibrary,
  type StaticLibraryPin,
} from "../../../tools/static-libraries.ts"
import { sha256Hex } from "./store.ts"

export const staticLibsPackageRoot = resolve(import.meta.dirname, "..")
export const repoRoot = resolve(staticLibsPackageRoot, "../..")
const sourcesRoot = resolve(staticLibsPackageRoot, ".sources")

function pinnedSource(library: StaticLibrary, pin: StaticLibraryPin): PinnedSource {
  return {
    archive: {
      label: `${STATIC_LIBS_ARCHIVE_SOURCE}/${library}`,
      url: pin.archive,
      sha256: pin.archiveSha256,
      bytes: pin.archiveBytes,
    },
    patches: pin.patches.map((patch) => ({
      file: resolve(staticLibsPackageRoot, "libraries", library, patch.path),
      sha256: patch.sha256,
    })),
  }
}

export function sourceDirectory(library: StaticLibrary, pin: StaticLibraryPin): string {
  const identity = pinnedSourceIdentity(pinnedSource(library, pin))
  return resolve(sourcesRoot, `${library}-${identity.slice(0, 16)}`)
}

/** The pinned upstream archive, from WAFFLE_UPSTREAM_ARCHIVE_DIR when set, verified by size and SHA-256. */
export function readStaticLibraryArchive(
  library: StaticLibrary,
  pin: StaticLibraryPin,
  env: NodeJS.ProcessEnv = process.env,
): Promise<Uint8Array> {
  return readPinnedArchive(pinnedSource(library, pin).archive, env)
}

function verifyLicenses(library: StaticLibrary, pin: StaticLibraryPin, tree: string): void {
  for (const license of pin.licenses) {
    const tracked = resolve(repoRoot, trackedLicensePath(library, license))
    assert.equal(
      sha256Hex(noticeBytes(readFileSync(resolve(tree, license.path)), license)),
      license.sha256,
      `${library} upstream ${license.path} differs from the lock`,
    )
    assert.equal(
      sha256Hex(readFileSync(tracked)),
      license.sha256,
      `${library} tracked license copy ${tracked} differs from the lock`,
    )
  }
}

/** Extract, patch and license-check one pinned source tree, published by one atomic rename. */
export function prepareSource(
  library: StaticLibrary,
  pin: StaticLibraryPin,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  return extractPinnedSource(
    pinnedSource(library, pin),
    sourceDirectory(library, pin),
    (tree) => verifyLicenses(library, pin, tree),
    env,
  )
}
