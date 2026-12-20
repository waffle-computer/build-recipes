import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import {
  BTOP_CONFIG_MEMBER,
  BTOP_CONFIG_PATH,
  BTOP_HOME_DEFAULTS_FILENAME,
  verifyBtopHomeDefaults,
} from "../payloads/btop.ts"
import type { AdmittedFamilyResult } from "../program-admission.ts"
import { FAMILY, FAMILY_PAYLOADS } from "../release-schema.ts"

export interface SingleFilePayloadReplay {
  readonly source: string
  readonly member: string
  readonly destination: string
}

/** Recreate the archive from the tagged file under the same runtime and runner as the producer. */
export function prepareBtopPayloadReplay(
  packageRoot: string,
  admitted: Pick<AdmittedFamilyResult, "payloads" | "files" | "fileDigests">,
  archivedPackage: string,
  replayDir: string,
  expectedReplayedFiles: Map<string, Uint8Array>,
): SingleFilePayloadReplay {
  const source = join(archivedPackage, BTOP_CONFIG_PATH)
  const path = join("dist", BTOP_HOME_DEFAULTS_FILENAME)
  assert.ok(admitted.files.includes(path), `Missing admitted ${path}`)
  const bytes = readFileSync(join(packageRoot, path))
  const { descriptor } = verifyBtopHomeDefaults(bytes, readFileSync(source), path)
  assert.deepEqual(admitted.payloads, [
    { ...FAMILY_PAYLOADS[FAMILY.BTOP][0], filename: BTOP_HOME_DEFAULTS_FILENAME, path, descriptor },
  ])
  assert.deepEqual(
    admitted.fileDigests.get(path),
    {
      bytes: descriptor.compressedBytes,
      sha256: descriptor.compressedSha256,
    },
    `${path} drifted since admission`,
  )
  expectedReplayedFiles.set(path, bytes)
  return { source, member: BTOP_CONFIG_MEMBER, destination: join(replayDir, path) }
}
