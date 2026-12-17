import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { resolve } from "node:path"
import { releaseDownload } from "@waffle-os/runtime/tooling"
import { readPinnedUpstreamArchive } from "../../../tools/runtime-bootstrap.ts"
import { noticeBytes } from "../../../tools/notices/source-notices.ts"
import {
  STATIC_LIBS_ARCHIVE_SOURCE,
  trackedLicensePath,
  type StaticLibrary,
  type StaticLibraryPin,
} from "../../../tools/static-libraries.ts"
import { publishDirectory, sha256Hex } from "./store.ts"

export const staticLibsPackageRoot = resolve(import.meta.dirname, "..")
export const repoRoot = resolve(staticLibsPackageRoot, "../..")
const sourcesRoot = resolve(staticLibsPackageRoot, ".sources")
const RECEIPT = ".waffle-source"
const DOWNLOAD_TIMEOUT_MS = 180_000

/** Archive digest plus every patch digest: one extracted tree per distinct patched source. */
export function sourceIdentity(pin: StaticLibraryPin): string {
  return sha256Hex(
    JSON.stringify({
      archive: pin.archiveSha256,
      patches: pin.patches.map((patch) => patch.sha256),
    }),
  )
}

export function sourceDirectory(library: StaticLibrary, pin: StaticLibraryPin): string {
  return resolve(sourcesRoot, `${library}-${sourceIdentity(pin).slice(0, 16)}`)
}

/** The pinned upstream archive, from WAFFLE_UPSTREAM_ARCHIVE_DIR when set, verified by size and SHA-256. */
export async function readStaticLibraryArchive(
  library: StaticLibrary,
  pin: StaticLibraryPin,
  env: NodeJS.ProcessEnv = process.env,
): Promise<Uint8Array> {
  const label = `${STATIC_LIBS_ARCHIVE_SOURCE}/${library}`
  const expected = { sha256: pin.archiveSha256, bytes: pin.archiveBytes, label }
  const archiveDir = env.WAFFLE_UPSTREAM_ARCHIVE_DIR
  if (archiveDir !== undefined) return readPinnedUpstreamArchive(archiveDir, expected)
  const response = await releaseDownload(pin.archive, { timeoutMs: DOWNLOAD_TIMEOUT_MS })
  assert.ok(response.ok, `${label} archive download failed: HTTP ${response.status}`)
  const bytes = new Uint8Array(await response.arrayBuffer())
  assert.equal(bytes.length, pin.archiveBytes, `${label} archive size mismatch`)
  assert.equal(sha256Hex(bytes), pin.archiveSha256, `${label} archive SHA-256 mismatch`)
  return bytes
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

function applyPatches(library: StaticLibrary, pin: StaticLibraryPin, tree: string): void {
  for (const patch of pin.patches) {
    const patchPath = resolve(staticLibsPackageRoot, "libraries", library, patch.path)
    assert.equal(sha256Hex(readFileSync(patchPath)), patch.sha256, `${patchPath} digest mismatch`)
    execFileSync("patch", ["-p1", "--forward", "--batch", "-i", patchPath], {
      cwd: tree,
      stdio: ["ignore", "inherit", "inherit"],
    })
  }
}

/** Extract, patch and license-check one pinned source tree, published by one atomic rename. */
export async function prepareSource(
  library: StaticLibrary,
  pin: StaticLibraryPin,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  const directory = sourceDirectory(library, pin)
  const identity = sourceIdentity(pin)
  const receipt = resolve(directory, RECEIPT)
  const verify = () => {
    assert.equal(readFileSync(receipt, "utf8"), identity, `${directory} source receipt mismatch`)
    verifyLicenses(library, pin, directory)
  }
  if (existsSync(receipt)) {
    verify()
    return directory
  }
  assert.ok(!existsSync(directory), `Unverified source directory present: ${directory}`)
  const bytes = await readStaticLibraryArchive(library, pin, env)
  mkdirSync(sourcesRoot, { recursive: true })
  const stage = mkdtempSync(resolve(sourcesRoot, `.stage-${library}-`))
  try {
    const archive = resolve(stage, "archive")
    const tree = resolve(stage, "tree")
    writeFileSync(archive, bytes)
    mkdirSync(tree)
    execFileSync("tar", ["-xf", archive, "--strip-components=1", "-C", tree], { stdio: "inherit" })
    applyPatches(library, pin, tree)
    verifyLicenses(library, pin, tree)
    writeFileSync(resolve(tree, RECEIPT), identity)
    publishDirectory(tree, directory, verify)
  } finally {
    rmSync(stage, { recursive: true, force: true })
  }
  return directory
}
