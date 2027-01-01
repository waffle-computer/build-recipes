import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { cpSync, existsSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { coreutilsStagedTrackedInputPaths } from "../../packages/coreutils/scripts/staged-cache-key.ts"
import { LIBPYTHON_INPUT_PATHS } from "../../packages/python/scripts/libpython.ts"
import { FAMILY, RELEASE_FAMILIES, type KnownFamily } from "../release-schema.ts"
import {
  BLENDER_STATIC_LIBRARIES,
  readStaticLibraryLock,
  staticLibraryClosure,
  staticLibraryInputs,
} from "../static-libraries.ts"
import { hashTrackedInputs, SOURCE_MANIFEST_FILENAME } from "./primitives.ts"
import {
  familyKeyPaths,
  isStagedProgramFamily,
  requiredSourceInputsForFamily,
} from "./program-key.ts"

/** The tests start other processes, which can take seconds on a busy machine. */
setDefaultTimeout(60_000)

const REPO_ROOT = resolve(import.meta.dirname, "../..")

/** The files that are tracked, or will be with the next commit. */
function sourceFiles(): readonly string[] {
  const listed = ["ls-files", "-z", "--cached", "--others", "--exclude-standard"]
  const output = execFileSync("git", listed, { cwd: REPO_ROOT, encoding: "utf8" })
  return output.split("\0").filter((path) => path !== "" && existsSync(join(REPO_ROOT, path)))
}

function archivedFiles(family: KnownFamily, files: readonly string[]): readonly string[] {
  const { requiredFiles, requiredTrees, requiredTrackedPrefixes } =
    requiredSourceInputsForFamily(family)
  const prefixes = requiredTrees.map((tree) => `${tree}/`).concat(requiredTrackedPrefixes)
  return files.filter(
    (path) => requiredFiles.includes(path) || prefixes.some((prefix) => path.startsWith(prefix)),
  )
}

/** The paths that the cache keys of a family's build cover. */
function keyPaths(family: KnownFamily): readonly string[] {
  if (isStagedProgramFamily(family)) return familyKeyPaths(family)
  if (family === FAMILY.COREUTILS) return coreutilsStagedTrackedInputPaths
  const lock = readStaticLibraryLock(REPO_ROOT)
  const libraries = staticLibraryInputs(staticLibraryClosure(lock, BLENDER_STATIC_LIBRARIES))
  return LIBPYTHON_INPUT_PATHS.concat(libraries.files, libraries.trees)
}

/** The Cargo manifests that the builds of Rust families start from and the repository has. */
const CARGO_MANIFESTS: Partial<Record<KnownFamily, string>> = {
  coreutils: "Cargo.toml",
  findutils: "Cargo.toml",
  [FAMILY.HOSTCTL]: `packages/${FAMILY.HOSTCTL}/Cargo.toml`,
  [FAMILY.INIT]: `packages/${FAMILY.INIT}/Cargo.toml`,
  sed: "packages/sed/Cargo.toml",
}
/** Cargo may have to download the toolchain and all crates. */
const CARGO_TIMEOUT_MS = 600_000

describe("the source archive of a family", () => {
  let scratch: string
  let files: readonly string[]
  /** The archived files of the repository in a folder without Git, with their list as an archive has it. */
  const unpack = (family: KnownFamily): string => {
    const root = join(scratch, family)
    if (existsSync(root)) return root
    const archived = archivedFiles(family, files)
    for (const path of archived) cpSync(join(REPO_ROOT, path), join(root, path))
    const manifest = JSON.stringify({ files: archived.map((path) => ({ path })) })
    writeFileSync(join(root, SOURCE_MANIFEST_FILENAME), manifest)
    symlinkSync(join(REPO_ROOT, "node_modules"), join(root, "node_modules"))
    return root
  }
  beforeAll(() => {
    scratch = mkdtempSync(join(tmpdir(), "archived-sources-"))
    files = sourceFiles()
  })
  afterAll(() => rmSync(scratch, { recursive: true, force: true }))

  // An offline rebuild runs from these files alone, and every build driver checks its program's
  // imports with this module.
  for (const family of RELEASE_FAMILIES) {
    test(`${family} holds all that tools/linked-artifacts.ts loads`, () => {
      const root = unpack(family)
      const load = `const { LINKED_ARTIFACTS } = await import("./tools/linked-artifacts.ts")
        console.log(LINKED_ARTIFACTS.length > 0)`
      const loaded = execFileSync(process.execPath, ["-e", load], { cwd: root, encoding: "utf8" })
      expect(loaded.trim()).toBe("true")
    })

    // Only CI reads the actions, so an archive leaves them out.
    test(`${family} holds every input of its build and lists them without Git`, () => {
      const inputs = hashTrackedInputs(REPO_ROOT, keyPaths(family), family)
      expect(hashTrackedInputs(unpack(family), keyPaths(family), family)).toEqual(
        inputs.filter((file) => !file.path.startsWith(".github/")),
      )
    })
  }

  for (const [family, manifest] of Object.entries(CARGO_MANIFESTS)) {
    test(
      `Cargo resolves the locked build of ${family}`,
      () => {
        const root = unpack(family as KnownFamily)
        const options = ["--locked", "--format-version=1", "--filter-platform=wasm32-wasip1"]
        const metadata = execFileSync(
          "cargo",
          ["metadata"].concat(options, ["--manifest-path", join(root, manifest)]),
          { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
        )
        expect(JSON.parse(metadata).packages.length).toBeGreaterThan(0)
      },
      CARGO_TIMEOUT_MS,
    )
  }
})
