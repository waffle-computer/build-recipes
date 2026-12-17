import assert from "node:assert/strict"
import { describe, setDefaultTimeout, test } from "bun:test"
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { relative, resolve } from "node:path"
import { BLENDER_STATIC_LIBRARIES } from "../../../tools/blender-inputs.ts"
import { pinnedBlenderArchives } from "../../../tools/offline/upstream-archives.ts"
import { LICENSE_CATEGORY } from "../../../tools/program-spdx.ts"
import { COPYLEFT_OPT_IN_FAMILIES, FAMILY } from "../../../tools/release-schema.ts"
import { readStaticLibraryLock, staticLibraryClosure } from "../../../tools/static-libraries.ts"
import { blenderLicenseClosure } from "../scripts/licenses.ts"
import { packageRoot, readBlenderLock, repoRoot } from "../scripts/lock.ts"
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

  test("declares the license closure of everything it links", () => {
    const closure = blenderLicenseClosure()
    const lock = JSON.parse(readFileSync(resolve(packageRoot, "sources.lock.json"), "utf8")) as {
      readonly spdxClosure: string
    }
    assert.equal(lock.spdxClosure, closure.effectiveSpdx)
    assert.equal(closure.category, LICENSE_CATEGORY.COPYLEFT)
    assert.ok((COPYLEFT_OPT_IN_FAMILIES as readonly string[]).includes(FAMILY.BLENDER))
  })

  test("pins the archives of Blender, CPython, its packages, libepoxy and each static library", () => {
    const labels = pinnedBlenderArchives(repoRoot).map((archive) => archive.label)
    const libraries = staticLibraryClosure(
      readStaticLibraryLock(repoRoot),
      BLENDER_STATIC_LIBRARIES,
    )
    for (const library of libraries) assert.ok(labels.includes(`static-libs/${library}`), library)
    for (const { name } of readBlenderLock().pythonPackages) {
      assert.ok(labels.includes(`blender-python/${name}`), name)
    }
    for (const label of ["blender/blender", "epoxy-wink/libepoxy"]) {
      assert.ok(labels.includes(label), label)
    }
    assert.equal(new Set(labels).size, labels.length)
  })
})
