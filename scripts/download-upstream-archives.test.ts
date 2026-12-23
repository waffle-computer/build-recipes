import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { test } from "bun:test"
import { runtimeBuildInputs } from "@waffle-os/runtime/tooling"
import { resolveEpoxyArchive } from "../packages/epoxy-wink/scripts/build-epoxy.ts"
import { downloadVerified as readGitArchive } from "../packages/git-wasi/scripts/build-git-wasi.ts"
import { readOrDownloadArchive as readJqArchive } from "../packages/jq/scripts/build-jq.ts"
import { readOrDownloadPythonArchive } from "../packages/python/scripts/python-source.ts"
import { readStaticLibraryArchive } from "../packages/static-libs/scripts/sources.ts"
import { fetchVerifiedArchive as readTarArchive } from "../packages/tar/scripts/build-tar.ts"
import {
  cachedWaylandArchive,
  UPSTREAM_NAMES as WAYLAND_UPSTREAM_NAMES,
} from "../packages/webgpu-sdk/scripts/build-wayland-sdk.ts"
import {
  GPU_STACK_ARCHIVE_SOURCE,
  UPSTREAM_ARCHIVE_FAMILIES,
} from "../tools/offline/upstream-archives.ts"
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
  upstreamArchiveCacheKey,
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

test("every archive-backed family pins exact byte lengths and sha256 digests", () => {
  for (const family of UPSTREAM_ARCHIVE_FAMILIES) {
    const archives = pinnedUpstreamArchivesForSource(family)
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

test("btop bundles its unmodified pinned source archive without a separate dependency download", () => {
  const lock = JSON.parse(readFileSync(join(REPO_ROOT, "packages/btop/sources.lock.json"), "utf8"))
  const { archive, commit, patches } = lock.upstream
  assert.deepEqual(patches, [])
  assert.equal(archive.url, `https://codeload.github.com/aristocratos/btop/tar.gz/${commit}`)
  assert.deepEqual(pinnedUpstreamArchivesForSource(FAMILY.BTOP), [archive])
  assert.deepEqual(pinnedUpstreamArchivesForFamily(FAMILY.BTOP), [archive])
})

test("coreutils fetches its GNU test oracle but keeps it out of the source bundle", () => {
  const labels = (archives: readonly { readonly label: string }[]) => archives.map((a) => a.label)
  assert.deepEqual(labels(pinnedUpstreamArchivesForFamily(FAMILY.COREUTILS)), [
    "coreutils/ncurses",
    "coreutils/icu-collator-data",
  ])
  assert.deepEqual(labels(pinnedUpstreamArchivesForSource(FAMILY.COREUTILS)), [
    "coreutils/ncurses",
    "coreutils/icu-collator-data",
    "coreutils/gnu-oracle",
  ])
})

test("an archive cache key changes with that source's archives and nothing else", () => {
  const root = mkdtempSync(resolve(tmpdir(), "waffle-archive-cache-key-"))
  const staticLibsLock = "packages/static-libs/sources.lock.json"
  try {
    for (const path of ["packages/bash/sources.lock.json", staticLibsLock]) {
      cpSync(join(REPO_ROOT, path), join(root, path), { recursive: true })
    }
    const bashKey = upstreamArchiveCacheKey(FAMILY.BASH)
    const staticLibsKey = upstreamArchiveCacheKey(STATIC_LIBS_ARCHIVE_SOURCE)
    assert.equal(upstreamArchiveCacheKey(FAMILY.BASH, root), bashKey)
    assert.equal(upstreamArchiveCacheKey(STATIC_LIBS_ARCHIVE_SOURCE, root), staticLibsKey)

    const zlib = readStaticLibraryLock(REPO_ROOT)[STATIC_LIBRARY.ZLIB].archiveSha256
    const lock = readFileSync(join(root, staticLibsLock), "utf8")
    writeFileSync(join(root, staticLibsLock), lock.replaceAll(zlib, sha256Hex("another zlib")))
    assert.equal(upstreamArchiveCacheKey(FAMILY.BASH, root), bashKey)
    assert.notEqual(upstreamArchiveCacheKey(STATIC_LIBS_ARCHIVE_SOURCE, root), staticLibsKey)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("the GPU stack source holds libepoxy and the Wayland SDK, as Blender pins them", () => {
  const archives = pinnedUpstreamArchivesForSource(GPU_STACK_ARCHIVE_SOURCE)
  const labels = archives.map((archive) => archive.label)
  assert.deepEqual(labels, [
    "epoxy-wink/libepoxy",
    "webgpu-sdk/wayland",
    "webgpu-sdk/wayland-protocols",
    "webgpu-sdk/libxkbcommon",
  ])
  const blender = pinnedUpstreamArchivesForSource(FAMILY.BLENDER)
  assert.deepEqual(
    blender.filter((archive) => labels.includes(archive.label)),
    archives,
  )
})

test("the runtime's Wayland pins are fetched from the GitHub mirror at the same commit and digest", () => {
  const path = join(runtimeBuildInputs().root, "tooling/program/wayland-sdk/sources.json")
  const runtimePins = JSON.parse(readFileSync(path, "utf8"))
  const archives = pinnedUpstreamArchivesForSource(GPU_STACK_ARCHIVE_SOURCE)
  for (const name of ["wayland", "wayland-protocols"]) {
    const archive = archives.find(({ label }) => label === `webgpu-sdk/${name}`)
    assert.ok(archive)
    const { url, sha256 } = runtimePins[name]
    const commit = /\/([0-9a-f]{40})\//.exec(url)?.[1]
    assert.ok(commit)
    assert.equal(archive.url, `https://github.com/wayland-mirror/${name}/archive/${commit}.tar.gz`)
    assert.equal(archive.sha256, sha256)
  }
})

test("no pinned archive comes from gitlab.freedesktop.org", () => {
  const sources = [STATIC_LIBS_ARCHIVE_SOURCE, GPU_STACK_ARCHIVE_SOURCE] as const
  const archives = UPSTREAM_ARCHIVE_FAMILIES.flatMap((family) =>
    pinnedUpstreamArchivesForSource(family),
  ).concat(sources.flatMap((source) => pinnedUpstreamArchivesForSource(source)))
  const hosts = new Set(archives.map((archive) => new URL(archive.url).hostname))
  assert.ok(!hosts.has("gitlab.freedesktop.org"))
})

test("the GPU stack builders refuse a linked archive and download a missing one", async () => {
  const scratch = mkdtempSync(resolve(tmpdir(), "waffle-gpu-stack-builders-"))
  const readers = [{ label: "epoxy-wink/libepoxy", read: resolveEpoxyArchive }].concat(
    WAYLAND_UPSTREAM_NAMES.map((name) => ({
      label: `webgpu-sdk/${name}`,
      read: (cacheDir?: string) => cachedWaylandArchive(name, cacheDir),
    })),
  )
  const pins = pinnedUpstreamArchivesForSource(GPU_STACK_ARCHIVE_SOURCE)
  assert.deepEqual(
    readers.map(({ label }) => label).toSorted(),
    pins.map((pin) => pin.label).toSorted(),
  )
  const previousDir = process.env.WAFFLE_UPSTREAM_ARCHIVE_DIR
  const previousFetch = globalThis.fetch
  const requested: string[] = []
  delete process.env.WAFFLE_UPSTREAM_ARCHIVE_DIR
  globalThis.fetch = (async (url: string) => {
    requested.push(url)
    return new Response("not the archive")
  }) as unknown as typeof globalThis.fetch
  try {
    writeFileSync(join(scratch, "outside.bin"), "link target")
    for (const { label, read } of readers) {
      const pin = pins.find((candidate) => candidate.label === label)
      assert.ok(pin)
      const cache = join(scratch, pin.sha256)
      await assert.rejects(read(cache), /size mismatch/)
      assert.deepEqual(requested.splice(0), [pin.url])

      mkdirSync(cache, { recursive: true })
      const entry = join(cache, cachedUpstreamArchiveFilename(pin.sha256))
      symlinkSync(join(scratch, "outside.bin"), entry)
      await assert.rejects(read(cache), /symlink/i)
      assert.deepEqual(requested, [])
    }
  } finally {
    globalThis.fetch = previousFetch
    if (previousDir !== undefined) process.env.WAFFLE_UPSTREAM_ARCHIVE_DIR = previousDir
    rmSync(scratch, { recursive: true, force: true })
  }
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
  assert.equal(parseCliArgs([FAMILY.BASH, "--cache-key"]).cacheKey, true)
  assert.deepEqual(parseCliArgs([FAMILY.BASH, "--out-dir", "/x", "--reuse-dir", "/y"]), {
    source: FAMILY.BASH,
    cacheKey: false,
    outDir: "/x",
    reuseDir: "/y",
  })
  assert.throws(() => parseCliArgs([FAMILY.BASH, "--out-dir", "/x", "--reuse-dir"]), /Usage/)
  assert.throws(() => parseCliArgs([FAMILY.BASH]), /Usage/)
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
