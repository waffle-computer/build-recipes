import { afterAll, beforeAll, expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { wasiTarget } from "@waffle-os/runtime/tooling"
import {
  ensureMesaSourceCache,
  verifyOfflineWinkPreflight,
  type MesaUpstreamPin,
} from "../packages/wink/scripts/build-wink.ts"
import {
  applyEnvOverrides,
  restoreEnv,
  sha256File,
  sourcesLock,
} from "../packages/wink/scripts/common.ts"

const REPOSITORY = "https://invalid.example.test/mesa.git"
const SOURCE_FILE = "meson.build"
const PARENT_SOURCE = "project('parent')\n"
const PINNED_SOURCE = "project('pinned')\n"

let scratch: string
let archives: string
let parentCommit: string
let pinnedCommit: string
let savedEnv: ReadonlyMap<string, string | undefined>

function git(...args: readonly string[]): string {
  const identity = ["-c", "user.name=CI", "-c", "user.email=ci@example.com"]
  const signing = ["-c", "commit.gpgsign=false"]
  return execFileSync("git", ["-C", join(scratch, "mesa")].concat(identity, signing, args), {
    encoding: "utf8",
  }).trim()
}

function commitSource(content: string): string {
  writeFileSync(join(scratch, "mesa", SOURCE_FILE), content)
  git("add", SOURCE_FILE)
  git("commit", "-q", "-m", content.trim())
  return git("rev-parse", "HEAD")
}

/** Puts an archive of `treeish` where offline builds look and returns its digest. */
function stageArchive(treeish: string): string {
  const path = join(scratch, "staged.tar.gz")
  git("archive", "--format=tar.gz", "--prefix=mesa/", `--output=${path}`, treeish)
  const sha256 = sha256File(path)
  writeFileSync(join(archives, `${sha256}.tar.gz`), readFileSync(path))
  return sha256
}

function mesaPin(revision: string, archiveSha256: string): MesaUpstreamPin {
  const archive = `https://invalid.example.test/mesa/archive/${revision}.tar.gz`
  return { repository: REPOSITORY, revision, archive, archiveSha256 }
}

function preflight(mesaWink: MesaUpstreamPin): void {
  verifyOfflineWinkPreflight(archives, wasiTarget, { ...sourcesLock.upstreams, mesaWink })
}

beforeAll(() => {
  scratch = mkdtempSync(join(tmpdir(), "waffle-wink-mesa-archive-"))
  archives = join(scratch, "archives")
  mkdirSync(archives)
  mkdirSync(join(scratch, "mesa"))
  git("init", "-q")
  parentCommit = commitSource(PARENT_SOURCE)
  pinnedCommit = commitSource(PINNED_SOURCE)
  savedEnv = applyEnvOverrides({ WAFFLE_UPSTREAM_ARCHIVE_DIR: archives })
})

afterAll(() => {
  restoreEnv(savedEnv)
  rmSync(scratch, { recursive: true, force: true })
})

test("an offline Mesa build takes the archive of the pinned commit", () => {
  const pin = mesaPin(pinnedCommit, stageArchive(pinnedCommit))
  const sourceDir = ensureMesaSourceCache({ cacheDir: join(scratch, "matching"), pin })
  expect(readFileSync(join(sourceDir, SOURCE_FILE), "utf8")).toBe(PINNED_SOURCE)
  /* Mesa passes, so the check goes on to the next archive, which is not staged here. */
  expect(() => preflight(pin)).toThrow("missing pinned dawn archive")
})

test("an offline Mesa build refuses an archive of another commit", () => {
  const pin = mesaPin(parentCommit, stageArchive(pinnedCommit))
  const mismatch = `mesa-wink archive is of commit ${pinnedCommit}, but the pinned revision is ${parentCommit}`
  const cacheDir = join(scratch, "mismatch")
  expect(() => ensureMesaSourceCache({ cacheDir, pin })).toThrow(mismatch)

  /* A cached source tree skips the extraction, but every build still starts with this check. */
  const cached = ensureMesaSourceCache({
    cacheDir,
    pin,
    populate: (stageDir) => writeFileSync(join(stageDir, SOURCE_FILE), PINNED_SOURCE),
  })
  expect(existsSync(join(cached, SOURCE_FILE))).toBe(true)
  expect(() => preflight(pin)).toThrow(mismatch)
})

test("an offline Mesa build refuses an archive that names no commit", () => {
  const pin = mesaPin(pinnedCommit, stageArchive(`${pinnedCommit}^{tree}`))
  const unnamed = `names no commit, expected ${pinnedCommit}`
  expect(() => ensureMesaSourceCache({ cacheDir: join(scratch, "unnamed"), pin })).toThrow(unnamed)
  expect(() => preflight(pin)).toThrow(unnamed)
})
