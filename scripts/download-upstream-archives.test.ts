import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { test } from "bun:test"
import { downloadVerified as readGitArchive } from "../packages/git-wasi/scripts/build-git-wasi.ts"
import { readOrDownloadArchive as readJqArchive } from "../packages/jq/scripts/build-jq.ts"
import { readOrDownloadPythonArchive } from "../packages/python/scripts/python-source.ts"
import { readStaticLibraryArchive } from "../packages/static-libs/scripts/sources.ts"
import { fetchVerifiedArchive as readTarArchive } from "../packages/tar/scripts/build-tar.ts"
import { FAMILY } from "../tools/release-schema.ts"
import { readPinnedUpstreamArchive } from "../tools/runtime-bootstrap.ts"
import {
  STATIC_LIBRARY,
  STATIC_LIBS_ARCHIVE_SOURCE,
  readStaticLibraryLock,
} from "../tools/static-libraries.ts"
import {
  cachedUpstreamArchiveFilename,
  parseCliArgs,
  pinnedUpstreamArchivesForFamily,
  pinnedUpstreamArchivesForSource,
} from "./download-upstream-archives.ts"

const REPO_ROOT = resolve(import.meta.dirname, "..")

const sha256Hex = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex")

async function withArchiveDirAndBlockedFetch<T>(
  archiveDir: string,
  fn: () => Promise<T>,
): Promise<T> {
  const previousDir = process.env.WAFFLE_UPSTREAM_ARCHIVE_DIR
  const previousFetch = globalThis.fetch
  let fetchCalls = 0
  process.env.WAFFLE_UPSTREAM_ARCHIVE_DIR = archiveDir
  globalThis.fetch = (async () => {
    fetchCalls += 1
    throw new Error("unexpected network fetch while WAFFLE_UPSTREAM_ARCHIVE_DIR is configured")
  }) as unknown as typeof globalThis.fetch
  try {
    return await fn()
  } finally {
    globalThis.fetch = previousFetch
    if (previousDir === undefined) delete process.env.WAFFLE_UPSTREAM_ARCHIVE_DIR
    else process.env.WAFFLE_UPSTREAM_ARCHIVE_DIR = previousDir
    assert.equal(fetchCalls, 0, "configured archive readers must never invoke network fetch")
  }
}

test("all four archive-backed families pin exact byte lengths and sha256 digests", () => {
  for (const family of [FAMILY.GIT_WASI, FAMILY.JQ, FAMILY.PYTHON, FAMILY.TAR] as const) {
    const archives = pinnedUpstreamArchivesForFamily(family)
    assert.ok(archives.length > 0, `${family} must declare pinned archives`)
    for (const archive of archives) {
      assert.match(archive.sha256, /^[0-9a-f]{64}$/, `${archive.label} sha256`)
      assert.ok(
        Number.isSafeInteger(archive.bytes) && archive.bytes > 0,
        `${archive.label} must pin positive integer byte length`,
      )
    }
  }
  const jqArchive = pinnedUpstreamArchivesForFamily(FAMILY.JQ)[0]!
  assert.equal(jqArchive.bytes, 1_959_950)
  const pyArchive = pinnedUpstreamArchivesForFamily(FAMILY.PYTHON)[0]!
  assert.equal(pyArchive.bytes, 27_960_396)
})

test("readPinnedUpstreamArchive verifies bytes, rejects missing, corrupt, and symlinked entries", () => {
  const scratch = mkdtempSync(resolve(tmpdir(), "waffle-upstream-archive-"))
  try {
    const payload = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8])
    const expectedSha = sha256Hex(payload)
    const filePath = join(scratch, cachedUpstreamArchiveFilename(expectedSha))

    assert.throws(
      () =>
        readPinnedUpstreamArchive(scratch, {
          sha256: expectedSha,
          bytes: payload.byteLength,
          label: "fixture",
        }),
      /Missing pre-downloaded fixture archive/,
    )

    writeFileSync(filePath, payload)
    const loaded = readPinnedUpstreamArchive(scratch, {
      sha256: expectedSha,
      bytes: payload.byteLength,
      label: "fixture",
    })
    assert.deepEqual(loaded, payload)

    // Wrong byte length.
    writeFileSync(filePath, payload.subarray(0, 4))
    assert.throws(
      () =>
        readPinnedUpstreamArchive(scratch, {
          sha256: expectedSha,
          bytes: payload.byteLength,
          label: "fixture",
        }),
      /byte length mismatch/,
    )

    // Same byte length, corrupt bytes.
    const flipped = new Uint8Array(payload)
    flipped[0] = (flipped[0] ?? 0) ^ 0xff
    writeFileSync(filePath, flipped)
    assert.throws(
      () =>
        readPinnedUpstreamArchive(scratch, {
          sha256: expectedSha,
          bytes: payload.byteLength,
          label: "fixture",
        }),
      /SHA-256 mismatch/,
    )

    // Symlinked entry must be refused.
    const realFile = join(scratch, "outside.bin")
    writeFileSync(realFile, payload)
    rmSync(filePath)
    symlinkSync(realFile, filePath)
    assert.throws(
      () =>
        readPinnedUpstreamArchive(scratch, {
          sha256: expectedSha,
          bytes: payload.byteLength,
          label: "fixture",
        }),
      /symlink/i,
    )
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
})

async function assertAllReadersReject(
  pattern: RegExp,
  gitArchive: { readonly url: string; readonly bytes: number; readonly sha256: string },
  tarArchive: { readonly url: string; readonly bytes: number; readonly sha256: string },
): Promise<void> {
  await assert.rejects(
    readGitArchive(gitArchive.url, gitArchive.bytes, gitArchive.sha256, "git"),
    pattern,
  )
  await assert.rejects(readJqArchive(), pattern)
  await assert.rejects(readOrDownloadPythonArchive(), pattern)
  await assert.rejects(
    readTarArchive(tarArchive.url, tarArchive.bytes, tarArchive.sha256, "libarchive"),
    pattern,
  )
}

test("git-wasi, jq, python, and tar archive readers fail locally on empty env, miss, corruption, and symlinks with zero network calls", async () => {
  const scratch = mkdtempSync(resolve(tmpdir(), "waffle-archive-readers-"))
  try {
    const [gitArchive] = pinnedUpstreamArchivesForFamily(FAMILY.GIT_WASI)
    const [jqArchive] = pinnedUpstreamArchivesForFamily(FAMILY.JQ)
    const [pyArchive] = pinnedUpstreamArchivesForFamily(FAMILY.PYTHON)
    const [tarArchive] = pinnedUpstreamArchivesForFamily(FAMILY.TAR)
    assert.ok(gitArchive && jqArchive && pyArchive && tarArchive)

    await withArchiveDirAndBlockedFetch("", async () => {
      await assertAllReadersReject(
        /WAFFLE_UPSTREAM_ARCHIVE_DIR must be a non-empty/,
        gitArchive,
        tarArchive,
      )
    })

    await withArchiveDirAndBlockedFetch(scratch, async () => {
      await assertAllReadersReject(/Missing pre-downloaded/, gitArchive, tarArchive)

      const gitPath = join(scratch, cachedUpstreamArchiveFilename(gitArchive.sha256))
      const jqPath = join(scratch, cachedUpstreamArchiveFilename(jqArchive.sha256))
      const pyPath = join(scratch, cachedUpstreamArchiveFilename(pyArchive.sha256))
      const tarPath = join(scratch, cachedUpstreamArchiveFilename(tarArchive.sha256))
      writeFileSync(gitPath, "corrupt-git")
      writeFileSync(jqPath, "corrupt-jq")
      writeFileSync(pyPath, "corrupt-python")
      writeFileSync(tarPath, "corrupt-tar")
      await assertAllReadersReject(/byte length mismatch/, gitArchive, tarArchive)

      const outsideTarget = join(scratch, "outside-archive.bin")
      writeFileSync(outsideTarget, "symlink-target")
      rmSync(gitPath)
      rmSync(jqPath)
      rmSync(pyPath)
      rmSync(tarPath)
      symlinkSync(outsideTarget, gitPath)
      symlinkSync(outsideTarget, jqPath)
      symlinkSync(outsideTarget, pyPath)
      symlinkSync(outsideTarget, tarPath)
      await assertAllReadersReject(/symlink/i, gitArchive, tarArchive)
    })
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
})

test("static-libs source pins every library archive and linking families carry their closure", async () => {
  const lock = readStaticLibraryLock(REPO_ROOT)
  const archives = pinnedUpstreamArchivesForSource(STATIC_LIBS_ARCHIVE_SOURCE)
  assert.deepEqual(
    archives.map((archive) => archive.sha256),
    Object.values(STATIC_LIBRARY).map((library) => lock[library].archiveSha256),
  )
  for (const family of [FAMILY.GIT_WASI, FAMILY.TAR] as const) {
    const labels = pinnedUpstreamArchivesForFamily(family).map((archive) => archive.label)
    assert.ok(labels.includes(`${STATIC_LIBS_ARCHIVE_SOURCE}/${STATIC_LIBRARY.ZLIB}`), family)
  }
  assert.equal(parseCliArgs([STATIC_LIBS_ARCHIVE_SOURCE, "--out-dir", "x"]).source, "static-libs")
  assert.throws(() => parseCliArgs(["zlib", "--out-dir", "x"]), /static-libs/)

  const scratch = mkdtempSync(resolve(tmpdir(), "waffle-static-lib-archives-"))
  try {
    await withArchiveDirAndBlockedFetch(scratch, async () => {
      await assert.rejects(
        readStaticLibraryArchive(STATIC_LIBRARY.ZSTD, lock[STATIC_LIBRARY.ZSTD]),
        /Missing pre-downloaded/,
      )
    })
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
})
