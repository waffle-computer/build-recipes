import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { gunzipSync } from "node:zlib";
import { createDeterministicTarGz } from "@waffle-os/runtime/tooling";
import {
  BLENDER_REQUIRED_RESOURCE_MARKERS,
  BLENDER_RESOURCES_FILENAME,
  BLENDER_SITE_PACKAGES_DIR,
  assertAllowedBlenderResourcePath,
  collectBlenderResourceEntries,
  createBlenderResourcesTarGz,
  readPinnedBlenderWheelLicenses,
  verifyBlenderResourcesArchive,
  type PinnedWheelLicense,
} from "./blender.ts";
import { BLENDER_RESOURCES_MOUNT_PATH } from "../release-schema.ts";

const SAMPLE_WHEEL_PATH = "attrs-25.3.0.dist-info/licenses/LICENSE";
const SAMPLE_WHEEL_BYTES = Buffer.from("MIT License (fixture)\n");
const SAMPLE_WHEEL_SHA256 = createHash("sha256").update(SAMPLE_WHEEL_BYTES).digest("hex");
const SAMPLE_WHEEL_LICENSES: readonly PinnedWheelLicense[] = [
  {
    packageName: "attrs",
    memberPath: `${BLENDER_SITE_PACKAGES_DIR}/${SAMPLE_WHEEL_PATH}`,
    sha256: SAMPLE_WHEEL_SHA256,
  },
];

function writeFixtureFile(root: string, relPath: string, content: string | Buffer): void {
  const fullPath = join(root, relPath);
  mkdirSync(dirname(fullPath), { recursive: true });
  writeFileSync(fullPath, content);
}

function makeResourcesFixture(): string {
  const root = mkdtempSync(join(tmpdir(), "blender-resources-"));
  writeFixtureFile(root, "datafiles/colormanagement/config.ocio", "ocio_profile_version: 2\n");
  writeFixtureFile(root, "datafiles/fonts/Inter.woff2", "woff2-fixture");
  writeFixtureFile(root, "extensions/system/placeholder.txt", "system-extensions\n");
  writeFixtureFile(root, "scripts/modules/bpy/utils/__init__.py", "# bpy.utils\n");
  writeFixtureFile(root, `${BLENDER_SITE_PACKAGES_DIR}/attr/__init__.py`, "# attrs\n");
  writeFixtureFile(root, `${BLENDER_SITE_PACKAGES_DIR}/${SAMPLE_WHEEL_PATH}`, SAMPLE_WHEEL_BYTES);
  return root;
}

describe("blender-resources payload", () => {
  test("reads all pinned wheel licenses from packages/blender/sources.lock.json", () => {
    const licenses = readPinnedBlenderWheelLicenses();
    expect(licenses.map((entry) => entry.packageName)).toEqual([
      "attrs",
      "cattrs",
      "certifi",
      "charset-normalizer",
      "idna",
      "requests",
      "typing-extensions",
      "urllib3",
    ]);
    for (const entry of licenses) {
      expect(entry.memberPath.startsWith(`${BLENDER_SITE_PACKAGES_DIR}/`)).toBe(true);
      expect(entry.sha256).toMatch(/^[0-9a-f]{64}$/);
    }
  });

  test("builds deterministic blender-resources.tgz, skips pycache, and round-trips through verifier", () => {
    const root = makeResourcesFixture();
    try {
      writeFixtureFile(root, "scripts/modules/__pycache__/init.cpython-315.pyc", "bytecode");
      writeFixtureFile(root, "scripts/modules/stale.pyc", "bytecode");

      const first = createBlenderResourcesTarGz(root, { wheelLicenses: SAMPLE_WHEEL_LICENSES });
      const second = createBlenderResourcesTarGz(root, { wheelLicenses: SAMPLE_WHEEL_LICENSES });
      expect(first.mountPath).toBe(BLENDER_RESOURCES_MOUNT_PATH);
      expect(Buffer.from(first.archive).equals(Buffer.from(second.archive))).toBe(true);

      const entries = collectBlenderResourceEntries(root);
      const reversedArchive = createDeterministicTarGz(entries.toReversed());
      expect(gunzipSync(first.archive).equals(gunzipSync(reversedArchive))).toBe(true);

      expect(first.described.descriptor.payloadCount).toBe(6);
      expect(first.described.files.has("scripts/modules/__pycache__/init.cpython-315.pyc")).toBe(
        false,
      );
      expect(first.described.files.has("scripts/modules/stale.pyc")).toBe(false);
      expect(first.described.files.has("datafiles/colormanagement/config.ocio")).toBe(true);
      expect(first.described.files.has(`${BLENDER_SITE_PACKAGES_DIR}/${SAMPLE_WHEEL_PATH}`)).toBe(
        true,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("rejects CPython stdlib duplication, disallowed roots, wasm, and bytecode", () => {
    for (const badPath of [
      "Lib/os.py",
      "python/lib/python3.15/os.py",
      "cross-build/wasm32-wasip1/pybuilddir.txt",
      "scripts/pybuilddir.txt",
      "scripts/_sysconfigdata__wasi_wasm32-wasi.py",
      "scripts/_sysconfig_vars__wasi_wasm32-wasi.json",
      "scripts/helper.wasm",
      "scripts/blender-symbols.json",
      "scripts/__pycache__/foo.pyc",
      "scripts/foo.pyc",
      "top-level-file.txt",
    ]) {
      expect(() => assertAllowedBlenderResourcePath(badPath, BLENDER_RESOURCES_FILENAME)).toThrow();
    }
  });

  test("rejects symlinks in the resources tree", () => {
    const root = makeResourcesFixture();
    try {
      symlinkSync("config.ocio", join(root, "datafiles/colormanagement/link.ocio"));
      expect(() =>
        createBlenderResourcesTarGz(root, { wheelLicenses: SAMPLE_WHEEL_LICENSES }),
      ).toThrow(/symlink/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("rejects archives missing required markers or with tampered wheel licenses", () => {
    const root = makeResourcesFixture();
    try {
      const baseEntries = collectBlenderResourceEntries(root);
      for (const marker of BLENDER_REQUIRED_RESOURCE_MARKERS) {
        const withoutMarker = createDeterministicTarGz(
          baseEntries.filter((entry) => entry.path !== marker),
        );
        expect(() =>
          verifyBlenderResourcesArchive(withoutMarker, BLENDER_RESOURCES_FILENAME, {
            wheelLicenses: SAMPLE_WHEEL_LICENSES,
          }),
        ).toThrow(marker);
      }

      const tampered = createDeterministicTarGz(
        baseEntries.map((entry) =>
          entry.path === `${BLENDER_SITE_PACKAGES_DIR}/${SAMPLE_WHEEL_PATH}`
            ? { ...entry, bytes: Buffer.from("TAMPERED") }
            : entry,
        ),
      );
      expect(() =>
        verifyBlenderResourcesArchive(tampered, BLENDER_RESOURCES_FILENAME, {
          wheelLicenses: SAMPLE_WHEEL_LICENSES,
        }),
      ).toThrow(/wheel license digest mismatch/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
