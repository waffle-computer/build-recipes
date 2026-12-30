import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { expect, setDefaultTimeout, test } from "bun:test"
import { programOptimizerPath } from "@waffle-os/runtime/tooling"
import { rawRoutesForFamily } from "../../scripts/build-family.ts"
import { wasiLibcNotices } from "../notices/library-notices.ts"
import { admitProgramArtifacts } from "../program-admission.ts"
import { BASH_PROGRAM_ID, FAMILY, GIT_PROGRAM_ID } from "../release-schema.ts"
import { readCommittedSdkLock, sha256Hex } from "../runtime-bootstrap.ts"
import { requiredSourceInputsForFamily } from "../staged-cache/program-key.ts"
import { STATIC_LIBRARY, STATIC_LIBS_LOCK_PATH } from "../static-libraries.ts"
import { TWO_FORKING_FUNCTIONS } from "../threads/two-forks-fixture.ts"
import { usualForks } from "../threads/usual-forks.ts"
import { defaultSdkCacheDir, verifyAndLoadInstalledSdk } from "../wafflify-cli.ts"
import { verifyFamilyOfflineProof } from "./family-offline-proof.ts"
import {
  buildPublicAndSpdxForAdmitted,
  resolveAvailableWasiLibcArchiveDir,
  stageFixtureWithNode,
} from "./offline-proof-fixture.ts"
import { cachedUpstreamArchiveFilename } from "./upstream-archives.ts"

setDefaultTimeout(120_000)

const REPO_ROOT = resolve(import.meta.dirname, "../..")
const ARCHIVED_LIST = ["_start"]
const EDITED_LIST = ["_start", "rare"]

type ForkingFamily = typeof FAMILY.BASH | typeof FAMILY.GIT_WASI

interface SourceLock {
  readonly upstream: Record<string, { archiveSha256: string; archiveBytes: number }>
}

function git(cwd: string, args: readonly string[]): string {
  const identity = ["-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid"]
  return execFileSync("git", identity.concat(args), { cwd, encoding: "utf8" }).trim()
}

/** A repository with the sources of one family. It borrows the objects of this one, and has no history. */
function createFamilyRepository(root: string, family: ForkingFamily) {
  const { requiredFiles, requiredTrees, requiredTrackedPrefixes } =
    requiredSourceInputsForFamily(family)
  const paths = requiredFiles.concat(requiredTrees, requiredTrackedPrefixes)
  const objects = git(REPO_ROOT, ["rev-parse", "--path-format=absolute", "--git-path", "objects"])
  mkdirSync(root)
  git(root, ["init", "-q"])
  writeFileSync(join(root, ".git/objects/info/alternates"), `${objects}\n`)
  git(root, ["checkout", "-q", git(REPO_ROOT, ["rev-parse", "HEAD"]), "--"].concat(paths))
  const list = join(root, "packages", family, "usual-forks.json")
  const editList = (names: readonly string[]) => writeFileSync(list, JSON.stringify(names))
  return {
    editList,
    commitList(names: readonly string[]): string {
      editList(names)
      git(root, ["add", "--update"])
      git(root, ["commit", "-q", "-m", "Fixture"])
      return git(root, ["rev-parse", "HEAD"])
    },
  }
}

/** Pins a few bytes in place of an upstream's archive, which would be a download of megabytes. */
function pinSmallArchive(lockPath: string, upstream: string, archiveDir: string): void {
  const lock = JSON.parse(readFileSync(lockPath, "utf8")) as SourceLock
  const pin = lock.upstream[upstream]
  assert.ok(pin, `${lockPath} has no ${upstream}`)
  const bytes = Buffer.from(`The archive of ${upstream}`)
  pin.archiveSha256 = sha256Hex(bytes)
  pin.archiveBytes = bytes.byteLength
  writeFileSync(lockPath, JSON.stringify(lock))
  writeFileSync(join(archiveDir, cachedUpstreamArchiveFilename(pin.archiveSha256)), bytes)
}

function compileForkingGuest(rawWasm: string): void {
  mkdirSync(dirname(rawWasm), { recursive: true })
  const flags = ["-", "-g", "--enable-bulk-memory", "--emit-target-features", "-o", rawWasm]
  const optimizer = programOptimizerPath(REPO_ROOT, process.env)
  execFileSync(optimizer, flags, { input: TWO_FORKING_FUNCTIONS })
}

const COPIES = ["fork", "fork-rest"]

async function proveArchivedListDecides(
  family: ForkingFamily,
  id: typeof BASH_PROGRAM_ID | typeof GIT_PROGRAM_ID,
  scratch: string,
): Promise<void> {
  const repoRoot = join(scratch, "repository")
  const upstreamArchiveDir = join(scratch, "upstream-archives")
  const distDir = join(scratch, "dist")
  mkdirSync(upstreamArchiveDir)
  mkdirSync(distDir)
  const repository = createFamilyRepository(repoRoot, family)
  pinSmallArchive(join(repoRoot, "packages", family, "sources.lock.json"), id, upstreamArchiveDir)
  if (family === FAMILY.GIT_WASI) {
    pinSmallArchive(join(repoRoot, STATIC_LIBS_LOCK_PATH), STATIC_LIBRARY.ZLIB, upstreamArchiveDir)
  }
  const archived = repository.commitList(ARCHIVED_LIST)

  // The build of a checkout whose list has a local edit.
  repository.editList(EDITED_LIST)
  const rawWasm = join(scratch, "raw", `${id}.wasm`)
  compileForkingGuest(rawWasm)
  const verification = { forkProfile: "continuation" } as const
  stageFixtureWithNode(rawWasm, join(distDir, `${id}.wasm`), {
    verification,
    usualForks: usualForks(id, repoRoot),
  })
  writeFileSync(join(distDir, "THIRD_PARTY_NOTICES.txt"), wasiLibcNotices())
  const admitted = admitProgramArtifacts(scratch, {
    family,
    requireCompanions: true,
    files: [`${id}.wasm`, `${id}-program.json`, "THIRD_PARTY_NOTICES.txt"]
      .concat(COPIES.map((kind) => `${id}.${kind}.wasm`))
      .map((file) => `dist/${file}`),
  })

  const lock = readCommittedSdkLock(REPO_ROOT)
  const sdkCacheDir = defaultSdkCacheDir(REPO_ROOT)
  const [route] = rawRoutesForFamily(family)
  assert.ok(route)
  const options = {
    repoRoot,
    family,
    packageRoot: scratch,
    lock,
    sdk: await verifyAndLoadInstalledSdk(REPO_ROOT, lock, { cacheDir: sdkCacheDir }),
    ...buildPublicAndSpdxForAdmitted(family, scratch, admitted.files),
    admitted,
    rawRoutes: [{ routeId: route.routeId, wasmPath: rawWasm }],
    sdkCacheDir,
    wasiLibcArchiveDir: resolveAvailableWasiLibcArchiveDir(),
    upstreamArchiveDir,
    verificationOverride: verification,
  }
  await assert.rejects(
    verifyFamilyOfflineProof({ ...options, sourceCommit: archived }),
    new RegExp(`Reconstructed (size|sha256) mismatch for dist/${id}`),
  )

  const committed = repository.commitList(EDITED_LIST)
  const proof = await verifyFamilyOfflineProof({ ...options, sourceCommit: committed })
  expect(proof.replayedPrograms).toEqual([id])
}

for (const [family, id] of [
  [FAMILY.BASH, BASH_PROGRAM_ID],
  [FAMILY.GIT_WASI, GIT_PROGRAM_ID],
] as const) {
  test(`${id}: the archive's list of usual forks decides the replay, not the checkout's`, async () => {
    const scratch = mkdtempSync(join(tmpdir(), "waffle-fork-list-"))
    try {
      await proveArchivedListDecides(family, id, scratch)
    } finally {
      rmSync(scratch, { recursive: true, force: true })
    }
  })
}
