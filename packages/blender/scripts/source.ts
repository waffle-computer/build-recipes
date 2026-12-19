import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { extractPinnedSource, pinnedSourceIdentity } from "../../../tools/pinned-source.ts"
import { sha256Hex } from "../../../tools/runtime-bootstrap.ts"
import { packageRoot, readBlenderLock, workRoot, type PinnedFile } from "./lock.ts"

const IDENTITY_LENGTH = 16

/** Patch directories, by what a patch changes. */
export const PATCH_CATEGORIES = ["build", "wasi", "ghost", "blendfile", "python", "gpu"] as const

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
