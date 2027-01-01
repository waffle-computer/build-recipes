import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { configFilename, verifyConfigArchive } from "../payloads/stock-config.ts";
import type { AdmittedFamilyResult } from "../program-admission.ts";
import { STOCK_CONFIGS, FAMILY_PAYLOADS, type ConfigFamily } from "../release-schema.ts";

export interface SingleFilePayloadReplay {
  readonly source: string;
  readonly member: string;
  readonly destination: string;
}

/** Recreate the archive from the tagged file under the same runtime and runner as the producer. */
export function prepareConfigReplay(
  family: ConfigFamily,
  packageRoot: string,
  admitted: Pick<AdmittedFamilyResult, "payloads" | "files" | "fileDigests">,
  archivedPackage: string,
  replayDir: string,
  expectedReplayedFiles: Map<string, Uint8Array>,
): SingleFilePayloadReplay {
  const source = join(archivedPackage, STOCK_CONFIGS[family].source);
  const path = join("dist", configFilename(family));
  assert.ok(admitted.files.includes(path), `Missing admitted ${path}`);
  const bytes = readFileSync(join(packageRoot, path));
  const { descriptor } = verifyConfigArchive(family, bytes, readFileSync(source), path);
  assert.deepEqual(admitted.payloads, [
    { ...FAMILY_PAYLOADS[family][0], filename: configFilename(family), path, descriptor },
  ]);
  assert.deepEqual(
    admitted.fileDigests.get(path),
    {
      bytes: descriptor.compressedBytes,
      sha256: descriptor.compressedSha256,
    },
    `${path} drifted since admission`,
  );
  expectedReplayedFiles.set(path, bytes);
  return { source, member: STOCK_CONFIGS[family].member, destination: join(replayDir, path) };
}
