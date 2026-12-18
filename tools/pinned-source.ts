import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { dirname, resolve } from "node:path"
import { releaseDownload } from "@waffle-os/runtime/tooling"
import { readPinnedUpstreamArchive, sha256Hex } from "./runtime-bootstrap.ts"

const RECEIPT = ".waffle-source"
/** A hang cap that still lets a slow connection finish the largest pinned archives (~100 MB). */
const DOWNLOAD_TIMEOUT_MS = 600_000
const RENAME_RACE_CODES: ReadonlySet<string> = new Set(["ENOTEMPTY", "EEXIST"])

export interface PinnedArchive {
  readonly label: string
  readonly url: string
  readonly sha256: string
  readonly bytes: number
}

export interface PinnedPatch {
  /** Absolute path of the patch file. */
  readonly file: string
  readonly sha256: string
}

/** An upstream archive and the patches applied to it, in order. */
export interface PinnedSource {
  readonly archive: PinnedArchive
  readonly patches: readonly PinnedPatch[]
}

/** The pinned archive, from WAFFLE_UPSTREAM_ARCHIVE_DIR when set, verified by size and SHA-256. */
export async function readPinnedArchive(
  archive: PinnedArchive,
  env: NodeJS.ProcessEnv = process.env,
): Promise<Uint8Array> {
  const archiveDir = env.WAFFLE_UPSTREAM_ARCHIVE_DIR
  if (archiveDir !== undefined) return readPinnedUpstreamArchive(archiveDir, archive)
  const response = await releaseDownload(archive.url, { timeoutMs: DOWNLOAD_TIMEOUT_MS })
  assert.ok(response.ok, `${archive.label} archive download failed: HTTP ${response.status}`)
  const bytes = new Uint8Array(await response.arrayBuffer())
  assert.equal(bytes.length, archive.bytes, `${archive.label} archive size mismatch`)
  assert.equal(sha256Hex(bytes), archive.sha256, `${archive.label} archive SHA-256 mismatch`)
  return bytes
}

/** Archive digest plus every patch digest: one extracted tree per distinct patched source. */
export function pinnedSourceIdentity(source: PinnedSource): string {
  const inputs = {
    archive: source.archive.sha256,
    patches: source.patches.map((patch) => patch.sha256),
  }
  return sha256Hex(new TextEncoder().encode(JSON.stringify(inputs)))
}

function applyPatch(patch: PinnedPatch, tree: string): void {
  assert.equal(
    sha256Hex(readFileSync(patch.file)),
    patch.sha256,
    `${patch.file} differs from its lock`,
  )
  execFileSync("patch", ["-p1", "-s", "--forward", "--batch", "--fuzz=0", "-i", patch.file], {
    cwd: tree,
    stdio: ["ignore", "inherit", "inherit"],
  })
}

/** The tree at `directory` if its receipt names exactly this source, with its files re-verified. */
function reuseTree(directory: string, identity: string, verify: (tree: string) => void): string {
  const receipt = resolve(directory, RECEIPT)
  assert.ok(existsSync(receipt), `Unverified source directory present: ${directory}`)
  assert.equal(readFileSync(receipt, "utf8"), identity, `${directory} holds a different source`)
  verify(directory)
  return directory
}

/** Move `tree` into place, unless another run published the same source first. */
function publishTree(tree: string, directory: string): void {
  try {
    renameSync(tree, directory)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === undefined || !RENAME_RACE_CODES.has(code)) throw error
  }
}

/**
 * Extract the pinned archive into `directory`, patch it and hand it to `verify`. The tree appears
 * by one rename, so an interrupted run leaves nothing at `directory`; a tree already there is
 * reused only when its receipt names this exact source.
 */
export async function extractPinnedSource(
  source: PinnedSource,
  directory: string,
  verify: (tree: string) => void,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  const identity = pinnedSourceIdentity(source)
  if (existsSync(directory)) return reuseTree(directory, identity, verify)
  const bytes = await readPinnedArchive(source.archive, env)
  const parent = dirname(directory)
  mkdirSync(parent, { recursive: true })
  const stage = mkdtempSync(resolve(parent, ".stage-"))
  try {
    const archive = resolve(stage, "archive")
    const tree = resolve(stage, "tree")
    writeFileSync(archive, bytes)
    mkdirSync(tree)
    execFileSync("tar", ["-xf", archive, "--strip-components=1", "-C", tree], { stdio: "inherit" })
    for (const patch of source.patches) applyPatch(patch, tree)
    verify(tree)
    writeFileSync(resolve(tree, RECEIPT), identity)
    publishTree(tree, directory)
  } finally {
    rmSync(stage, { recursive: true, force: true })
  }
  return reuseTree(directory, identity, verify)
}
