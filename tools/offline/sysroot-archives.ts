import assert from "node:assert/strict";
import {
  readDeterministicTarGzEntries,
  type WasiLibcPin,
  type WasiTarget,
} from "@waffle-os/runtime/tooling";
import { FAMILY, type KnownFamily } from "../release-schema.ts";
import { sha256Hex } from "../runtime-bootstrap.ts";
import { familyKeySpecs, isStagedProgramFamily } from "../staged-cache/program-key.ts";

const SYSROOT_ROOT = "sysroot";
const SYSROOT_PREFIX = "sysroot/";

export interface OfflineSysrootArchives {
  readonly sysrootArchivesByTarget: ReadonlyMap<WasiTarget, Uint8Array>;
  readonly cxxSysrootArchivesByTarget?: ReadonlyMap<WasiTarget, Uint8Array>;
}

export function requiresCxxSysroot(family: KnownFamily): boolean {
  return (
    family === FAMILY.BLENDER ||
    (isStagedProgramFamily(family) && familyKeySpecs[family].cpp === true)
  );
}

function stripSysrootArchiveFiles(
  expected: WasiLibcPin["sysroots"][WasiTarget],
  archiveBytes: Uint8Array,
): Map<string, Buffer> {
  const { asset: assetName, target, sha256 } = expected;
  assert.equal(
    sha256Hex(archiveBytes),
    sha256,
    `Sysroot archive for ${target} disagrees with archived SDK pin ${assetName}`,
  );
  const parsed = readDeterministicTarGzEntries(archiveBytes, assetName, false);
  assert.equal(parsed.symlinks.size, 0, `${assetName}: sysroot archive must not contain symlinks`);
  assert.ok(parsed.files.size > 0, `${assetName}: sysroot archive contains no files`);
  for (const dir of parsed.directories) {
    assert.ok(
      dir === SYSROOT_ROOT || dir.startsWith(SYSROOT_PREFIX),
      `${assetName}: unexpected directory outside ${SYSROOT_PREFIX}: ${dir}`,
    );
  }
  const stripped = new Map<string, Buffer>();
  for (const [entryPath, payload] of parsed.files) {
    assert.ok(
      entryPath.startsWith(SYSROOT_PREFIX),
      `${assetName}: unexpected entry outside ${SYSROOT_PREFIX}: ${entryPath}`,
    );
    stripped.set(entryPath.slice(SYSROOT_PREFIX.length), payload);
  }
  return stripped;
}

/** The SDK ships C++ headers and libraries as a separate overlay for the same triple. */
export function verifiedSysrootFiles(
  family: KnownFamily,
  target: WasiTarget,
  pin: WasiLibcPin,
  archives: OfflineSysrootArchives,
): Map<string, Buffer> {
  const c = archives.sysrootArchivesByTarget.get(target);
  assert.ok(c, `Offline build missing sysroot archive for required target ${target}`);
  const files = stripSysrootArchiveFiles(pin.sysroots[target], c);
  if (!requiresCxxSysroot(family)) return files;
  const cxx = archives.cxxSysrootArchivesByTarget?.get(target);
  assert.ok(cxx, `Offline build missing C++ sysroot archive for required target ${target}`);
  for (const [path, bytes] of stripSysrootArchiveFiles(pin.cxxSysroots[target], cxx)) {
    assert.ok(!files.has(path), `C++ sysroot would overwrite ${path} in the C sysroot`);
    files.set(path, bytes);
  }
  return files;
}
