import assert from "node:assert/strict"
import { describe, setDefaultTimeout, test } from "bun:test"
import { existsSync, mkdtempSync, rmSync, readdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { readWasiLibcPin, runtimeBuildInputs } from "@waffle-os/runtime/tooling"
import { installLibraryNotices } from "../../../tools/notices/installed-notices.ts"
import { relative, resolve } from "node:path"
import { pinnedBlenderArchives } from "../../../tools/offline/upstream-archives.ts"
import { readPinnedUpstreamArchive } from "../../../tools/runtime-bootstrap.ts"
import { LICENSE_CATEGORY } from "../../../tools/program-spdx.ts"
import { COPYLEFT_OPT_IN_FAMILIES, FAMILY } from "../../../tools/release-schema.ts"
import {
  BLENDER_STATIC_LIBRARIES,
  STATIC_LIBRARY,
  readStaticLibraryLock,
  staticLibraryClosure,
} from "../../../tools/static-libraries.ts"
import {
  blenderComponents,
  blenderLicenseClosure,
  blenderLibraryNotices,
  installedNotices,
} from "../scripts/licenses.ts"
import { packageRoot, readBlenderLock, repoRoot } from "../scripts/lock.ts"
import { blenderFeatures } from "../scripts/options.ts"
import { PATCH_CATEGORIES, prepareBlenderSource } from "../scripts/source.ts"

setDefaultTimeout(600_000)

const PATCH_FILE = new RegExp(`^patches/(${PATCH_CATEGORIES.join("|")})/\\d{4}-[a-z0-9-]+\\.patch$`)

function patchFilesOnDisk(): readonly string[] {
  const root = resolve(packageRoot, "patches")
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(packageRoot, resolve(entry.parentPath, entry.name)))
    .toSorted()
}

describe("Blender source pin", () => {
  test("locks every patch on disk, numbered within its category", () => {
    const locked = readBlenderLock().source.patches.map((patch) =>
      relative(packageRoot, patch.file),
    )
    for (const path of locked) assert.match(path, PATCH_FILE)
    assert.deepEqual(locked.toSorted(), patchFilesOnDisk())
  })

  test("applies to the pinned archive and keeps the locked license texts", async () => {
    const tree = await prepareBlenderSource()
    assert.ok(existsSync(resolve(tree, "source/blender/makesdna/DNA_file_pointer_ids.hh")))
    assert.equal(await prepareBlenderSource(), tree)
  })

  test("requires the threaded Manifold solver and ships its source and notices", () => {
    const flags = blenderFeatures()
    for (const option of ["WITH_STRICT_BUILD_OPTIONS", "WITH_TBB", "WITH_MANIFOLD"]) {
      assert.deepEqual(
        flags.filter((flag) => flag.startsWith(`-D${option}=`)),
        [`-D${option}=ON`],
      )
    }
    const name = STATIC_LIBRARY.MANIFOLD
    assert.ok(BLENDER_STATIC_LIBRARIES.includes(name))
    const pin = readStaticLibraryLock(repoRoot)[name]
    const components = blenderComponents().filter((component) => component.name === name)
    assert.deepEqual(components, [{ name, spdx: pin.spdx }])
    const notices = blenderLibraryNotices([]).filter((block) => block.includes(pin.archiveSha256))
    assert.equal(notices.length, 1)
    assert.ok(notices[0]!.includes(pin.spdx))
  })

  test("accounts for each installed font family once, including both DejaVu licenses", async () => {
    const tree = await prepareBlenderSource()
    const files = readdirSync(resolve(tree, "release/datafiles/fonts"))
    assert.equal(files.length, 24)
    assert.ok(files.includes("DejaVuSansMono.woff2"))
    assert.ok(files.includes("Inter.woff2"))
    assert.equal(files.filter((file) => /^Noto.*\.woff2$/.test(file)).length, 22)
    const components = blenderComponents()
    for (const font of [
      { name: "Inter", spdx: "OFL-1.1" },
      { name: "Noto Fonts", spdx: "OFL-1.1" },
      { name: "DejaVu Sans Mono", spdx: "LicenseRef-Arev-Fonts AND Bitstream-Vera" },
    ]) {
      assert.deepEqual(
        components.filter(({ name }) => name === font.name),
        [font],
      )
    }
  })

  test("credits Berkeley for the LZW code in LibTIFF", () => {
    const tiff = readStaticLibraryLock(repoRoot)[STATIC_LIBRARY.LIBTIFF]
    const block = blenderLibraryNotices([]).find((text) => text.includes(tiff.archiveSha256))
    assert.ok(block)
    assert.match(
      block,
      /This product includes software developed by the University of California, Berkeley\./,
    )
    assert.ok(block.includes("libtiff/tif_lzw.c"))
    assert.ok(block.includes("BSD-4.3TAHOE"))
  })

  test("declares the license closure of everything it links or ships", () => {
    const closure = blenderLicenseClosure()
    const lock = readBlenderLock()
    for (const id of [
      "HPND",
      "HPND-sell-variant",
      "MIT-open-group",
      "ISC",
      "blessing",
      "bzip2-1.0.6",
      "OFL-1.1",
      "LicenseRef-Arev-Fonts",
      "Bitstream-Vera",
    ]) {
      assert.ok(closure.selectedBranches.includes(id), id)
    }
    assert.equal(lock.wasiLibc.tag, readWasiLibcPin(runtimeBuildInputs().root).tag)
    assert.equal(lock.spdxClosure, closure.effectiveSpdx)
    assert.equal(closure.category, LICENSE_CATEGORY.COPYLEFT)
    assert.ok((COPYLEFT_OPT_IN_FAMILIES as readonly string[]).includes(FAMILY.BLENDER))
  })

  test("pins the archives of Blender, CPython, its packages, libepoxy and each static library", () => {
    const archives = pinnedBlenderArchives(repoRoot)
    const directory = process.env.WAFFLE_UPSTREAM_ARCHIVE_DIR
    if (directory) {
      for (const archive of archives) readPinnedUpstreamArchive(directory, archive)
    }
    const labels = archives.map((archive) => archive.label)
    const libraries = staticLibraryClosure(
      readStaticLibraryLock(repoRoot),
      BLENDER_STATIC_LIBRARIES,
    )
    for (const library of libraries) assert.ok(labels.includes(`static-libs/${library}`), library)
    for (const { name } of readBlenderLock().pythonPackages) {
      assert.ok(labels.includes(`blender-python/${name}`), name)
    }
    for (const label of [
      "blender/blender",
      "epoxy-wink/libepoxy",
      "wink/mesaWink",
      "wink/dawn",
      "webgpu-sdk/wayland",
      "webgpu-sdk/wayland-protocols",
      "webgpu-sdk/libxkbcommon",
      "static-libs/manifold",
      "static-libs/bzip2",
      "static-libs/sqlite",
    ]) {
      assert.ok(labels.includes(label), label)
    }
    assert.equal(new Set(labels).size, labels.length)
  })
})

test("collects every component once across linked prefixes and rejects missing notices", () => {
  const root = mkdtempSync(resolve(tmpdir(), "blender-notices-"))
  const prefixes = ["gpu", "tint"].map((name) => resolve(root, name))
  try {
    for (const [index, name] of ["wink", "sdk", "tint"].entries()) {
      installLibraryNotices(prefixes[Math.floor(index / 2)]!, name, [{ heading: name, body: name }])
    }
    const notices = installedNotices(prefixes.concat(prefixes))
    assert.deepEqual(notices, ["## sdk\n\nsdk", "## tint\n\ntint", "## wink\n\nwink"])
    rmSync(resolve(root, "gpu/share/licenses/sdk/NOTICES.txt"))
    assert.throws(() => installedNotices(prefixes), /NOTICES.txt/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
