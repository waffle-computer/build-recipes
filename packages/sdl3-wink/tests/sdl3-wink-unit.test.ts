import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { describe, test } from "bun:test"
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type {
  DisplayGpuBinding,
  DisplayGpuClient,
  DisplaySurface,
  RuntimeLocalListener,
} from "@waffle-os/runtime"
import { readWasiLibcPin, wasiTarget } from "@waffle-os/runtime/tooling"
import { stagedIncludeDir, stageWebGpuSdkHeaders } from "../../webgpu-sdk/scripts/build-sdk.ts"
import { buildWaylandSdk } from "../../webgpu-sdk/scripts/build-wayland-sdk.ts"
import {
  resolveOfflineSysrootEnv,
  type SysrootInstaller,
} from "../../webgpu-sdk/scripts/offline-sysroot.ts"
import {
  applyEnvOverrides,
  buildRoot as winkBuildRoot,
  restoreEnv,
  sha256Bytes,
  sha256File,
  sourcesLock as winkSourcesLock,
} from "../../wink/scripts/common.ts"
import { buildSdl3, ensureSdlSourceCache, type SdlUpstreamPin } from "../scripts/build-sdl3.ts"
import { buildSdl3ContractTestWasm, buildSdl3Demo } from "../scripts/build-demo.ts"
import { assertNoDebugOrNameCustomSections } from "../../wink/scripts/wasm-sections.ts"
import { buildRoot, repoRoot, runtimePackageRoot, sourcesLock } from "../scripts/common.ts"
import { startMultiWindowWaylandCompositor } from "./wayland-compositor.ts"

const TEST_CLIENT_ID = 1
const TEST_BINDING_ID = 101
const TEST_TICKET = 7
const TEST_WIDTH = 160
const TEST_HEIGHT = 120
const TEST_CLOSE_ERRNO = 32
const TEST_SYNC_NON_DISCONNECT_ERRNO = 29
const TEST_SYNC_EPIPE_ERRNO = 64
const WL_HEADER_BYTES = 8
const WL_DISPLAY_ID = 1
const WL_REGISTRY_ID = 2
const WL_COMPOSITOR_ID = 3
const WL_XDG_WM_BASE_ID = 4
const WL_GPU_MGR_ID = 5
const WL_SURFACE_ID = 6
const WL_XDG_SURFACE_ID = 7
const WL_XDG_TOPLEVEL_ID = 8
const WL_GPU_SURFACE_ID = 9
const WL_BUFFER_ID = 10
const WL_SYNC_CALLBACK_ID = 11

const WL_OP = {
  DISPLAY_SYNC: 0,
  DISPLAY_GET_REGISTRY: 1,
  DISPLAY_EVENT_DELETE_ID: 1,
  CALLBACK_EVENT_DONE: 0,
  REGISTRY_BIND: 0,
  COMPOSITOR_CREATE_SURFACE: 0,
  XDG_WM_BASE_GET_SURFACE: 2,
  XDG_SURFACE_GET_TOPLEVEL: 1,
  XDG_TOPLEVEL_EVENT_CLOSE: 1,
  GPU_MGR_GET_SURFACE: 1,
  GPU_SURF_REDEEM_TICKET: 1,
  SURFACE_ATTACH: 1,
  SURFACE_COMMIT: 6,
} as const

const NETWORK_TRAP_COMMANDS = ["curl", "gh", "git", "wget", "uv"] as const

const WL_OPCODE_MASK = 0xffff

const MOCK_SOCK_OP = {
  ACCEPTED: "accepted",
  RECEIVE: "receive",
  REPLY: "reply",
  SEND: "send",
} as const

const TEST_REV = "4e674cb5601907a402fe4bdee0d1cd23fcb0a5e9"
const TEST_REPO = "https://invalid.example.test/SDL.git"

function withTempDir<T>(prefix: string, run: (dir: string) => T): T {
  const base = process.env.WASI_LIBC_SCRATCH_ROOT ?? tmpdir()
  const dir = mkdtempSync(join(base, prefix))
  try {
    return run(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function withOfflineArchiveEnv<T>(archiveDir: string | undefined, run: () => T): T {
  const prev = process.env.WAFFLE_UPSTREAM_ARCHIVE_DIR
  if (archiveDir === undefined) {
    delete process.env.WAFFLE_UPSTREAM_ARCHIVE_DIR
  } else {
    process.env.WAFFLE_UPSTREAM_ARCHIVE_DIR = archiveDir
  }
  try {
    return run()
  } finally {
    if (prev === undefined) {
      delete process.env.WAFFLE_UPSTREAM_ARCHIVE_DIR
    } else {
      process.env.WAFFLE_UPSTREAM_ARCHIVE_DIR = prev
    }
  }
}

function createPinnedTarball(
  workDir: string,
  topDirName: string,
  files: Readonly<Record<string, string>>,
): { readonly archivePath: string; readonly sha256: string } {
  const srcRoot = join(workDir, "src", topDirName)
  mkdirSync(srcRoot, { recursive: true })
  for (const [relPath, content] of Object.entries(files)) {
    writeFileSync(join(srcRoot, relPath), content)
  }
  const rawTarPath = join(workDir, `${topDirName}.tar.gz`)
  execFileSync("tar", ["-czf", rawTarPath, "-C", join(workDir, "src"), topDirName])
  const sha256 = sha256Bytes(readFileSync(rawTarPath))
  const archivePath = join(workDir, `${sha256}.tar.gz`)
  writeFileSync(archivePath, readFileSync(rawTarPath))
  return { archivePath, sha256 }
}

function encodeWlMsg(objectId: number, opcode: number, words: readonly number[]): Uint8Array {
  const total = WL_HEADER_BYTES + words.length * 4
  const out = new Uint8Array(total)
  const dv = new DataView(out.buffer)
  dv.setUint32(0, objectId, true)
  dv.setUint32(4, ((total << 16) | opcode) >>> 0, true)
  for (let i = 0; i < words.length; i += 1) {
    dv.setUint32(WL_HEADER_BYTES + i * 4, words[i]! >>> 0, true)
  }
  return out
}

function encodeRegistryBindMsg(globalName: number, iface: string, newId: number): Uint8Array {
  const raw = new TextEncoder().encode(`${iface}\0`)
  const padded = Math.ceil(raw.byteLength / 4) * 4
  const payloadBytes = 4 + 4 + padded + 4 + 4
  const total = WL_HEADER_BYTES + payloadBytes
  const out = new Uint8Array(total)
  const dv = new DataView(out.buffer)
  dv.setUint32(0, WL_REGISTRY_ID, true)
  dv.setUint32(4, ((total << 16) | WL_OP.REGISTRY_BIND) >>> 0, true)
  dv.setUint32(8, globalName, true)
  dv.setUint32(12, raw.byteLength, true)
  out.set(raw, 16)
  dv.setUint32(16 + padded, 1, true)
  dv.setUint32(20 + padded, newId, true)
  return out
}

function concatChunks(chunks: readonly Uint8Array[]): Uint8Array {
  let total = 0
  for (const chunk of chunks) {
    total += chunk.byteLength
  }
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return out
}

interface MockListenerHarness {
  readonly listener: RuntimeLocalListener
  readonly pushClientBytes: (bytes: Uint8Array) => void
  readonly failCloseEventSendWith: (errno: number) => void
  readonly failSyncDoneSendWith: (errno: number) => void
  readonly waitCloseSent: () => Promise<void>
  readonly waitSyncDoneSent: () => Promise<void>
  readonly waitSyncDeleteIdSent: () => Promise<void>
  readonly closePeer: () => void
}

function isWlPacket(
  bytes: Uint8Array | undefined,
  expectedObj: number,
  expectedOp: number,
): boolean {
  if (!bytes || bytes.byteLength < WL_HEADER_BYTES) return false
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const objectId = dv.getUint32(0, true)
  const opcode = dv.getUint32(4, true) & WL_OPCODE_MASK
  return objectId === expectedObj && opcode === expectedOp
}

function createMockListenerHarness(): MockListenerHarness {
  const channel = new MessageChannel()
  const recvQueue: Uint8Array[] = []
  let pendingRecvId: number | null = null
  let closeSendErrno = 0
  let syncDoneErrno = 0
  let closed = false
  let closeSentSeen = false
  let resolveCloseSent: (() => void) | null = null
  const closeSentPromise = new Promise<void>((resolve) => {
    resolveCloseSent = resolve
  })
  let syncDoneSentSeen = false
  let resolveSyncDoneSent: (() => void) | null = null
  const syncDoneSentPromise = new Promise<void>((resolve) => {
    resolveSyncDoneSent = resolve
  })
  let syncDeleteIdSentSeen = false
  let resolveSyncDeleteIdSent: (() => void) | null = null
  const syncDeleteIdSentPromise = new Promise<void>((resolve) => {
    resolveSyncDeleteIdSent = resolve
  })

  const flushRecv = (): void => {
    if (pendingRecvId === null || recvQueue.length === 0) return
    const id = pendingRecvId
    pendingRecvId = null
    const data = recvQueue.shift()!
    channel.port2.postMessage({ op: MOCK_SOCK_OP.REPLY, id, errno: 0, data })
  }

  const isSyncDeleteIdPacket = (bytes: Uint8Array | undefined): boolean => {
    if (!isWlPacket(bytes, WL_DISPLAY_ID, WL_OP.DISPLAY_EVENT_DELETE_ID)) return false
    if (!bytes || bytes.byteLength < WL_HEADER_BYTES + 4) return false
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    return view.getUint32(WL_HEADER_BYTES, true) === WL_SYNC_CALLBACK_ID
  }

  const resolveSendErrno = (bytes: Uint8Array | undefined): number => {
    if (isWlPacket(bytes, WL_XDG_TOPLEVEL_ID, WL_OP.XDG_TOPLEVEL_EVENT_CLOSE)) {
      return closeSendErrno
    }
    if (isWlPacket(bytes, WL_SYNC_CALLBACK_ID, WL_OP.CALLBACK_EVENT_DONE)) {
      return syncDoneErrno
    }
    return 0
  }

  const notifySendObserved = (bytes: Uint8Array | undefined): void => {
    if (isWlPacket(bytes, WL_XDG_TOPLEVEL_ID, WL_OP.XDG_TOPLEVEL_EVENT_CLOSE)) {
      closeSentSeen = true
      resolveCloseSent?.()
      return
    }
    if (isWlPacket(bytes, WL_SYNC_CALLBACK_ID, WL_OP.CALLBACK_EVENT_DONE)) {
      syncDoneSentSeen = true
      resolveSyncDoneSent?.()
      return
    }
    if (isSyncDeleteIdPacket(bytes)) {
      syncDeleteIdSentSeen = true
      resolveSyncDeleteIdSent?.()
    }
  }

  channel.port2.onmessage = ({
    data,
  }: MessageEvent<{ op: string; id: number; data?: Uint8Array }>) => {
    if (closed) return
    if (data.op === MOCK_SOCK_OP.SEND) {
      const errno = resolveSendErrno(data.data)
      channel.port2.postMessage({ op: MOCK_SOCK_OP.REPLY, id: data.id, errno })
      notifySendObserved(data.data)
      return
    }
    if (data.op === MOCK_SOCK_OP.RECEIVE) {
      pendingRecvId = data.id
      flushRecv()
    }
  }

  const listener = {
    port: channel.port1,
    openFile: async () => "mock-keymap-handle",
    release: async () => {},
    close: async () => {
      closed = true
      channel.port1.close()
      channel.port2.close()
    },
  } as unknown as RuntimeLocalListener

  return {
    listener,
    pushClientBytes(bytes: Uint8Array): void {
      recvQueue.push(bytes)
      flushRecv()
    },
    failCloseEventSendWith(errno: number): void {
      closeSendErrno = errno
    },
    failSyncDoneSendWith(errno: number): void {
      syncDoneErrno = errno
    },
    waitCloseSent(): Promise<void> {
      return closeSentSeen ? Promise.resolve() : closeSentPromise
    },
    waitSyncDoneSent(): Promise<void> {
      return syncDoneSentSeen ? Promise.resolve() : syncDoneSentPromise
    },
    waitSyncDeleteIdSent(): Promise<void> {
      return syncDeleteIdSentSeen ? Promise.resolve() : syncDeleteIdSentPromise
    },
    closePeer(): void {
      closed = true
      channel.port1.close()
      channel.port2.close()
    },
  }
}

function buildWindowSetupPackets(): Uint8Array {
  return concatChunks([
    encodeWlMsg(WL_DISPLAY_ID, WL_OP.DISPLAY_GET_REGISTRY, [WL_REGISTRY_ID]),
    encodeRegistryBindMsg(1, "wl_compositor", WL_COMPOSITOR_ID),
    encodeRegistryBindMsg(2, "xdg_wm_base", WL_XDG_WM_BASE_ID),
    encodeRegistryBindMsg(3, "waffle_webgpu_manager_v1", WL_GPU_MGR_ID),
    encodeWlMsg(WL_COMPOSITOR_ID, WL_OP.COMPOSITOR_CREATE_SURFACE, [WL_SURFACE_ID]),
    encodeWlMsg(WL_XDG_WM_BASE_ID, WL_OP.XDG_WM_BASE_GET_SURFACE, [
      WL_XDG_SURFACE_ID,
      WL_SURFACE_ID,
    ]),
    encodeWlMsg(WL_XDG_SURFACE_ID, WL_OP.XDG_SURFACE_GET_TOPLEVEL, [WL_XDG_TOPLEVEL_ID]),
    encodeWlMsg(WL_SURFACE_ID, WL_OP.SURFACE_COMMIT, []),
  ])
}

function buildBindAndCommitPackets(): Uint8Array {
  return concatChunks([
    encodeWlMsg(WL_GPU_MGR_ID, WL_OP.GPU_MGR_GET_SURFACE, [WL_GPU_SURFACE_ID, WL_SURFACE_ID]),
    encodeWlMsg(WL_GPU_SURFACE_ID, WL_OP.GPU_SURF_REDEEM_TICKET, [
      WL_BUFFER_ID,
      TEST_TICKET,
      0,
      TEST_WIDTH,
      TEST_HEIGHT,
    ]),
    encodeWlMsg(WL_SURFACE_ID, WL_OP.SURFACE_ATTACH, [WL_BUFFER_ID, 0, 0]),
    encodeWlMsg(WL_SURFACE_ID, WL_OP.SURFACE_COMMIT, []),
  ])
}

function createMockGpuClient(onCommit: () => Promise<void>): DisplayGpuClient {
  const controller = new AbortController()
  const mockBinding: DisplayGpuBinding = {
    id: TEST_BINDING_ID,
    resizeGeneration: 1,
    commit: () => onCommit(),
    abandon: async () => {},
    dispose: async () => {},
  }
  return {
    signal: controller.signal,
    bind: async () => mockBinding,
  } as unknown as DisplayGpuClient
}

function testStageWebGpuHeadersFromCleanDir(): void {
  /* Remove staged include output first to prove stageWebGpuSdkHeaders recreates webgpu/webgpu.h cleanly. */
  rmSync(stagedIncludeDir, { recursive: true, force: true })
  assert.equal(existsSync(join(stagedIncludeDir, "webgpu/webgpu.h")), false)

  const headers = stageWebGpuSdkHeaders()
  assert.equal(headers.stagedIncludeDir, stagedIncludeDir)
  assert.ok(existsSync(join(headers.stagedIncludeDir, "webgpu/webgpu.h")))
  assert.ok(headers.inputFiles.length >= 4)
  for (const inputFile of headers.inputFiles) {
    assert.ok(existsSync(inputFile), `Expected header input file to exist: ${inputFile}`)
    assert.ok(sha256File(inputFile).length === 64)
  }
}

function testSdlOfflineCompleteMissingAndCorruptArchives(): void {
  withTempDir("sdl3-offline-archives-", (root) => {
    const archiveDir = join(root, "archives")
    mkdirSync(archiveDir, { recursive: true })
    const { archivePath, sha256 } = createPinnedTarball(archiveDir, "SDL-test", {
      "CMakeLists.txt": "cmake_minimum_required(VERSION 3.16)\n",
    })
    assert.ok(existsSync(archivePath))

    const pin: SdlUpstreamPin = {
      repository: TEST_REPO,
      revision: TEST_REV,
      archive: "https://invalid.example.test/SDL.tar.gz",
      archiveSha256: sha256,
    }

    /* 1. Complete verified archive populates cold cache offline without touching git/network. */
    const cacheComplete = join(root, "cache-complete")
    const dirComplete = withOfflineArchiveEnv(archiveDir, () =>
      ensureSdlSourceCache({ cacheDir: cacheComplete, pin }),
    )
    assert.ok(existsSync(join(dirComplete, "CMakeLists.txt")))

    /* 2. Missing archive in WAFFLE_UPSTREAM_ARCHIVE_DIR fails immediately before any git fetch. */
    const emptyArchiveDir = join(root, "empty-archives")
    mkdirSync(emptyArchiveDir, { recursive: true })
    const cacheMissing = join(root, "cache-missing")
    assert.throws(
      () =>
        withOfflineArchiveEnv(emptyArchiveDir, () =>
          ensureSdlSourceCache({ cacheDir: cacheMissing, pin }),
        ),
      /Strict offline mode.*missing pinned sdl3 archive/,
    )

    /* 3. Corrupt archive fails checksum verification immediately before any git fetch. */
    const corruptArchiveDir = join(root, "corrupt-archives")
    mkdirSync(corruptArchiveDir, { recursive: true })
    writeFileSync(join(corruptArchiveDir, `${sha256}.tar.gz`), "corrupted-bytes")
    const cacheCorrupt = join(root, "cache-corrupt")
    assert.throws(
      () =>
        withOfflineArchiveEnv(corruptArchiveDir, () =>
          ensureSdlSourceCache({ cacheDir: cacheCorrupt, pin }),
        ),
      /Strict offline mode.*sdl3 archive checksum mismatch/,
    )

    /* 4. Empty WAFFLE_UPSTREAM_ARCHIVE_DIR string also fails immediately. */
    assert.throws(
      () =>
        withOfflineArchiveEnv("", () =>
          ensureSdlSourceCache({ cacheDir: join(root, "cache-empty-env"), pin }),
        ),
      /WAFFLE_UPSTREAM_ARCHIVE_DIR must be a non-empty/,
    )
  })
}

async function testCompositorFinalCommitRejectionDoesNotHang(): Promise<void> {
  const harness = createMockListenerHarness()
  const gpuClient = createMockGpuClient(() => Promise.reject(new Error("injected commit failure")))
  const compositor = startMultiWindowWaylandCompositor({
    listener: harness.listener,
    keymapHandle: "mock-keymap-handle",
    keymapSize: 16,
    waitGpuClient: async () => gpuClient,
    createDisplaySurface: () => ({
      canvas: {} as HTMLCanvasElement,
      surface: { dispose: () => {} } as unknown as DisplaySurface,
    }),
  })

  try {
    harness.listener.port.onmessage?.(
      new MessageEvent("message", {
        data: { op: MOCK_SOCK_OP.ACCEPTED, client: TEST_CLIENT_ID },
      }),
    )
    harness.pushClientBytes(buildWindowSetupPackets())
    await compositor.waitForWindow(1)

    const neverExitingProcess = new Promise<void>(() => {})
    harness.pushClientBytes(buildBindAndCommitPackets())
    await assert.rejects(() => compositor.raceFatal(neverExitingProcess), /injected commit failure/)
  } finally {
    await assert.rejects(() => compositor.close(), /injected commit failure/)
    harness.closePeer()
  }
}

async function testCompositorCloseSendFailureDoesNotHang(): Promise<void> {
  const harness = createMockListenerHarness()
  const gpuClient = createMockGpuClient(async () => {})
  const compositor = startMultiWindowWaylandCompositor({
    listener: harness.listener,
    keymapHandle: "mock-keymap-handle",
    keymapSize: 16,
    waitGpuClient: async () => gpuClient,
    createDisplaySurface: () => ({
      canvas: {} as HTMLCanvasElement,
      surface: { dispose: () => {} } as unknown as DisplaySurface,
    }),
  })

  try {
    harness.listener.port.onmessage?.(
      new MessageEvent("message", {
        data: { op: MOCK_SOCK_OP.ACCEPTED, client: TEST_CLIENT_ID },
      }),
    )
    harness.pushClientBytes(buildWindowSetupPackets())
    await compositor.waitForWindow(1)

    const neverExitingProcess = new Promise<void>(() => {})
    harness.failCloseEventSendWith(TEST_CLOSE_ERRNO)
    compositor.sendClose(1)
    await assert.rejects(
      () => compositor.raceFatal(neverExitingProcess),
      /Wayland close event send failed for slot 1 with errno 32/,
    )
  } finally {
    await assert.rejects(
      () => compositor.close(),
      /Wayland close event send failed for slot 1 with errno 32/,
    )
    harness.closePeer()
  }
}

async function withAsyncNetworkTrapped<T>(
  trapDir: string,
  envOverrides: Readonly<Record<string, string | undefined>>,
  run: (logFile: string) => Promise<T>,
): Promise<T> {
  const binDir = join(trapDir, "bin")
  const logFile = join(trapDir, "network-attempted.log")
  mkdirSync(binDir, { recursive: true })
  for (const cmd of NETWORK_TRAP_COMMANDS) {
    const scriptPath = join(binDir, cmd)
    writeFileSync(
      scriptPath,
      `#!/bin/sh\necho "${cmd} $*" >> ${JSON.stringify(logFile)}\nexit 99\n`,
    )
    chmodSync(scriptPath, 0o755)
  }

  const saved = applyEnvOverrides({
    ...envOverrides,
    PATH: `${binDir}:${process.env.PATH ?? ""}`,
  })

  const prevFetch = globalThis.fetch
  globalThis.fetch = ((input: unknown) => {
    writeFileSync(logFile, `fetch ${String(input)}\n`, { flag: "a" })
    throw new Error(`NETWORK_TRAP: unexpected fetch(${String(input)})`)
  }) as unknown as typeof globalThis.fetch

  try {
    return await run(logFile)
  } finally {
    globalThis.fetch = prevFetch
    restoreEnv(saved)
  }
}

const SDL_TEST_ARCHIVE_CACHE = join(buildRoot, "test-offline-archives")
const WINK_TEST_ARCHIVE_CACHE = join(winkBuildRoot, "test-offline-archives")
const WAYLAND_CACHE_DIR = join(repoRoot, ".waffle-cache/wayland-sdk")
const SDK_ARCHIVE_CACHE_DIR = join(repoRoot, ".waffle-cache/sdk")

function findVerifiedArchive(
  dirs: readonly (string | undefined)[],
  names: readonly string[],
  sha256: string,
): string | null {
  for (const dir of dirs) {
    if (!dir) continue
    const hit = names
      .map((name) => join(dir, name))
      .find((p) => existsSync(p) && sha256File(p) === sha256)
    if (hit) return hit
  }
  return null
}

function stageRealTestArchive(
  targetDir: string,
  filename: string,
  sha256: string,
  url: string,
  extraLookupDirs: readonly string[],
): string {
  const dest = join(targetDir, filename)
  if (existsSync(dest) && sha256File(dest) === sha256) return dest
  mkdirSync(targetDir, { recursive: true })
  const lookupDirs = [
    process.env.WAFFLE_UPSTREAM_ARCHIVE_DIR,
    ...extraLookupDirs,
    SDL_TEST_ARCHIVE_CACHE,
    WINK_TEST_ARCHIVE_CACHE,
  ]
  const existing = findVerifiedArchive(lookupDirs, [filename, `${sha256}.tar.gz`], sha256)
  if (existing) {
    copyFileSync(existing, dest)
    return dest
  }
  mkdirSync(SDL_TEST_ARCHIVE_CACHE, { recursive: true })
  const cached = join(SDL_TEST_ARCHIVE_CACHE, filename)
  const tmpPath = `${cached}.${process.pid}.tmp`
  execFileSync("curl", ["-fsSL", "--retry", "3", "-o", tmpPath, url], { stdio: "inherit" })
  assert.equal(sha256File(tmpPath), sha256, `Downloaded ${filename} SHA-256 mismatch`)
  copyFileSync(tmpPath, cached)
  rmSync(tmpPath, { force: true })
  copyFileSync(cached, dest)
  return dest
}

function copyDirectoryFiles(srcDir: string, destDir: string): void {
  for (const file of readdirSync(srcDir)) {
    copyFileSync(join(srcDir, file), join(destDir, file))
  }
}

async function testColdBuildEntrypointsOfflineNetworkTrapped(): Promise<void> {
  const base = process.env.WASI_LIBC_SCRATCH_ROOT ?? tmpdir()
  const root = mkdtempSync(join(base, "sdl3-cold-offline-"))
  try {
    const emptyArchiveDir = join(root, "empty-archives")
    const corruptArchiveDir = join(root, "corrupt-archives")
    const validWaylandNoSysrootDir = join(root, "valid-wayland-no-sysroot")
    const validWaylandCorruptSysrootDir = join(root, "valid-wayland-corrupt-sysroot")
    const sdlWithSysrootMissingTransitiveDir = join(root, "sdl-valid-sysroot-missing-transitive")
    const allSourcesNoSysrootDir = join(root, "all-sources-no-sysroot")
    const allSourcesCorruptSysrootDir = join(root, "all-sources-corrupt-sysroot")
    const coldSysrootRoot = join(root, "cold-sysroot")
    const coldSdlCache = join(root, "cold-sdl-cache")
    const coldWinkCache = join(root, "cold-wink-cache")
    for (const dir of [
      emptyArchiveDir,
      corruptArchiveDir,
      validWaylandNoSysrootDir,
      validWaylandCorruptSysrootDir,
      sdlWithSysrootMissingTransitiveDir,
      allSourcesNoSysrootDir,
      allSourcesCorruptSysrootDir,
      coldSysrootRoot,
      coldSdlCache,
      coldWinkCache,
    ]) {
      mkdirSync(dir, { recursive: true })
    }

    const waylandSources = JSON.parse(
      readFileSync(join(runtimePackageRoot, "tooling/program/wayland-sdk/sources.json"), "utf8"),
    ) as {
      readonly wayland: { readonly url: string; readonly sha256: string }
      readonly "wayland-protocols": { readonly url: string; readonly sha256: string }
      readonly libxkbcommon: { readonly url: string; readonly sha256: string }
    }
    const libcPin = readWasiLibcPin(runtimePackageRoot)
    const cSysrootAsset = libcPin.sysroots[wasiTarget]
    const cxxSysrootAsset = libcPin.cxxSysroots[wasiTarget]
    const releaseBase = `https://github.com/${libcPin.repository}/releases/download/${libcPin.tag}`

    writeFileSync(join(corruptArchiveDir, `${waylandSources.wayland.sha256}.tar.gz`), "bad-wayland")
    writeFileSync(
      join(corruptArchiveDir, `${sourcesLock.upstreams.sdl3.archiveSha256}.tar.gz`),
      "bad-sdl3",
    )

    for (const entry of [
      waylandSources.wayland,
      waylandSources["wayland-protocols"],
      waylandSources.libxkbcommon,
    ]) {
      const ext = entry.url.endsWith(".tar.xz") ? ".tar.xz" : ".tar.gz"
      stageRealTestArchive(
        validWaylandNoSysrootDir,
        `${entry.sha256}${ext}`,
        entry.sha256,
        entry.url,
        [WAYLAND_CACHE_DIR],
      )
    }
    copyDirectoryFiles(validWaylandNoSysrootDir, validWaylandCorruptSysrootDir)
    copyDirectoryFiles(validWaylandNoSysrootDir, allSourcesNoSysrootDir)
    writeFileSync(join(validWaylandCorruptSysrootDir, cSysrootAsset.asset), "corrupt-c-sysroot")

    /* Valid SDL3 + valid C/C++ sysroots WITHOUT Mesa/Tint/Wayland (missing transitive dep). */
    stageRealTestArchive(
      sdlWithSysrootMissingTransitiveDir,
      `${sourcesLock.upstreams.sdl3.archiveSha256}.tar.gz`,
      sourcesLock.upstreams.sdl3.archiveSha256,
      sourcesLock.upstreams.sdl3.archive,
      [],
    )
    stageRealTestArchive(
      sdlWithSysrootMissingTransitiveDir,
      cSysrootAsset.asset,
      cSysrootAsset.sha256,
      `${releaseBase}/${cSysrootAsset.asset}`,
      [SDK_ARCHIVE_CACHE_DIR],
    )
    stageRealTestArchive(
      sdlWithSysrootMissingTransitiveDir,
      cxxSysrootAsset.asset,
      cxxSysrootAsset.sha256,
      `${releaseBase}/${cxxSysrootAsset.asset}`,
      [SDK_ARCHIVE_CACHE_DIR],
    )

    /* All valid SDL3 + Wink + Tint + Wayland sources (no sysroot + corrupt sysroot). */
    copyFileSync(
      join(
        sdlWithSysrootMissingTransitiveDir,
        `${sourcesLock.upstreams.sdl3.archiveSha256}.tar.gz`,
      ),
      join(allSourcesNoSysrootDir, `${sourcesLock.upstreams.sdl3.archiveSha256}.tar.gz`),
    )
    const winkUp = winkSourcesLock.upstreams
    for (const spec of [
      winkUp.mesaWink,
      winkUp.dawn,
      winkUp.abseilCpp,
      winkUp.spirvTools,
      winkUp.spirvHeaders,
    ]) {
      stageRealTestArchive(
        allSourcesNoSysrootDir,
        `${spec.archiveSha256}.tar.gz`,
        spec.archiveSha256,
        spec.archive,
        [],
      )
    }
    copyDirectoryFiles(allSourcesNoSysrootDir, allSourcesCorruptSysrootDir)
    writeFileSync(join(allSourcesCorruptSysrootDir, cSysrootAsset.asset), "corrupt-c-sysroot")

    let installerCalls = 0
    const spyInstaller: SysrootInstaller = () => {
      installerCalls += 1
      throw new Error("Installer must not start during failed offline preflight")
    }

    const coldBaseEnv = {
      WAFFLE_SYSROOT_ROOT: coldSysrootRoot,
      WAFFLE_SDL3_SOURCE_CACHE: coldSdlCache,
      WAFFLE_WINK_SOURCE_CACHE: coldWinkCache,
      WAFFLE_WASI_LIBC_ARCHIVE: undefined,
      WAFFLE_WASI_CXX_ARCHIVE: undefined,
      WAFFLE_DEV_SYSROOT: undefined,
    }

    /* 1. Missing source archives fail before any installer or network call. */
    await withAsyncNetworkTrapped(
      join(root, "trap-missing"),
      { ...coldBaseEnv, WAFFLE_UPSTREAM_ARCHIVE_DIR: emptyArchiveDir },
      async (logFile) => {
        await assert.rejects(
          () => buildWaylandSdk([wasiTarget], { runInstaller: spyInstaller }),
          /Strict offline mode.*missing pinned wayland archive/,
        )
        await assert.rejects(
          () => buildSdl3([wasiTarget], { runInstaller: spyInstaller }),
          /Strict offline mode.*missing pinned sdl3 archive/,
        )
        assert.throws(
          () => resolveOfflineSysrootEnv({ target: wasiTarget, cpp: false }),
          /Strict offline mode.*missing pinned wasi-libc/,
        )
        assert.equal(installerCalls, 0, "Installer started on missing source archives")
        assert.equal(existsSync(logFile), false, "Network attempted on cold missing offline build")
      },
    )

    /* 2. Corrupt source archives fail before any installer or network call. */
    await withAsyncNetworkTrapped(
      join(root, "trap-corrupt"),
      { ...coldBaseEnv, WAFFLE_UPSTREAM_ARCHIVE_DIR: corruptArchiveDir },
      async (logFile) => {
        await assert.rejects(
          () => buildWaylandSdk([wasiTarget], { runInstaller: spyInstaller }),
          /wayland offline archive checksum mismatch/,
        )
        await assert.rejects(
          () => buildSdl3([wasiTarget], { runInstaller: spyInstaller }),
          /Strict offline mode.*sdl3 archive checksum mismatch/,
        )
        assert.equal(installerCalls, 0, "Installer started on corrupt source archives")
        assert.equal(existsSync(logFile), false, "Network attempted on cold corrupt offline build")
      },
    )

    /* 3. Valid Wayland sources with missing/corrupt sysroot fail BEFORE installer starts. */
    await withAsyncNetworkTrapped(
      join(root, "trap-wayland-missing-sysroot"),
      { ...coldBaseEnv, WAFFLE_UPSTREAM_ARCHIVE_DIR: validWaylandNoSysrootDir },
      async (logFile) => {
        await assert.rejects(
          () => buildWaylandSdk([wasiTarget], { runInstaller: spyInstaller }),
          /Strict offline mode.*missing pinned wasi-libc/,
        )
        assert.equal(installerCalls, 0, "Installer started on missing Wayland sysroot")
        assert.equal(existsSync(logFile), false, "Network attempted on missing Wayland sysroot")
      },
    )

    await withAsyncNetworkTrapped(
      join(root, "trap-wayland-corrupt-sysroot"),
      { ...coldBaseEnv, WAFFLE_UPSTREAM_ARCHIVE_DIR: validWaylandCorruptSysrootDir },
      async (logFile) => {
        await assert.rejects(
          () => buildWaylandSdk([wasiTarget], { runInstaller: spyInstaller }),
          /Strict offline mode.*wasi-libc.*checksum mismatch/,
        )
        assert.equal(installerCalls, 0, "Installer started on corrupt Wayland sysroot")
        assert.equal(existsSync(logFile), false, "Network attempted on corrupt Wayland sysroot")
      },
    )

    /* 4. Valid SDL3 + valid C/C++ sysroots with missing transitive Mesa archive fail BEFORE installer starts. */
    await withAsyncNetworkTrapped(
      join(root, "trap-sdl-missing-transitive"),
      { ...coldBaseEnv, WAFFLE_UPSTREAM_ARCHIVE_DIR: sdlWithSysrootMissingTransitiveDir },
      async (logFile) => {
        await assert.rejects(
          () => buildSdl3([wasiTarget], { runInstaller: spyInstaller }),
          /Strict offline mode.*missing pinned mesa-wink archive/,
        )
        assert.equal(installerCalls, 0, "Installer started despite missing transitive Mesa archive")
        assert.equal(existsSync(logFile), false, "Network attempted on missing transitive archive")
      },
    )

    /* 5. All valid SDL3 + Wink + Tint + Wayland sources with missing/corrupt sysroot fail BEFORE installer starts. */
    await withAsyncNetworkTrapped(
      join(root, "trap-sdl-missing-sysroot"),
      { ...coldBaseEnv, WAFFLE_UPSTREAM_ARCHIVE_DIR: allSourcesNoSysrootDir },
      async (logFile) => {
        await assert.rejects(
          () => buildSdl3([wasiTarget], { runInstaller: spyInstaller }),
          /Strict offline mode.*missing pinned wasi-libc/,
        )
        assert.equal(installerCalls, 0, "Installer started despite missing SDL3 sysroot")
        assert.equal(existsSync(logFile), false, "Network attempted on missing SDL3 sysroot")
      },
    )

    await withAsyncNetworkTrapped(
      join(root, "trap-sdl-corrupt-sysroot"),
      { ...coldBaseEnv, WAFFLE_UPSTREAM_ARCHIVE_DIR: allSourcesCorruptSysrootDir },
      async (logFile) => {
        await assert.rejects(
          () => buildSdl3([wasiTarget], { runInstaller: spyInstaller }),
          /Strict offline mode.*wasi-libc.*checksum mismatch/,
        )
        assert.equal(installerCalls, 0, "Installer started despite corrupt SDL3 sysroot")
        assert.equal(existsSync(logFile), false, "Network attempted on corrupt SDL3 sysroot")
      },
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

async function testCompositorPostCloseSyncFailureRejectsPromptly(): Promise<void> {
  const harness = createMockListenerHarness()
  const gpuClient = createMockGpuClient(async () => {})
  const compositor = startMultiWindowWaylandCompositor({
    listener: harness.listener,
    keymapHandle: "mock-keymap-handle",
    keymapSize: 16,
    waitGpuClient: async () => gpuClient,
    createDisplaySurface: () => ({
      canvas: {} as HTMLCanvasElement,
      surface: { dispose: () => {} } as unknown as DisplaySurface,
    }),
  })

  try {
    harness.listener.port.onmessage?.(
      new MessageEvent("message", {
        data: { op: MOCK_SOCK_OP.ACCEPTED, client: TEST_CLIENT_ID },
      }),
    )
    harness.pushClientBytes(buildWindowSetupPackets())
    await compositor.waitForWindow(1)

    /* Send final close and wait until it succeeds (slot.closeSent === true). */
    compositor.sendClose(1)
    await harness.waitCloseSent()

    /* Inject a non-disconnect error on the teardown wl_callback.done sync reply. */
    harness.failSyncDoneSendWith(TEST_SYNC_NON_DISCONNECT_ERRNO)
    const neverExitingProcess = new Promise<void>(() => {})
    harness.pushClientBytes(encodeWlMsg(WL_DISPLAY_ID, WL_OP.DISPLAY_SYNC, [WL_SYNC_CALLBACK_ID]))
    await assert.rejects(
      () => compositor.raceFatal(neverExitingProcess),
      /Wayland socket send failed with errno 29/,
    )
  } finally {
    await assert.rejects(() => compositor.close(), /Wayland socket send failed with errno 29/)
    harness.closePeer()
  }
}

async function testCompositorPostCloseDisconnectErrnoIsSuppressed(): Promise<void> {
  const harness = createMockListenerHarness()
  const gpuClient = createMockGpuClient(async () => {})
  const compositor = startMultiWindowWaylandCompositor({
    listener: harness.listener,
    keymapHandle: "mock-keymap-handle",
    keymapSize: 16,
    waitGpuClient: async () => gpuClient,
    createDisplaySurface: () => ({
      canvas: {} as HTMLCanvasElement,
      surface: { dispose: () => {} } as unknown as DisplaySurface,
    }),
  })

  try {
    harness.listener.port.onmessage?.(
      new MessageEvent("message", {
        data: { op: MOCK_SOCK_OP.ACCEPTED, client: TEST_CLIENT_ID },
      }),
    )
    harness.pushClientBytes(buildWindowSetupPackets())
    await compositor.waitForWindow(1)

    compositor.sendClose(1)
    await harness.waitCloseSent()

    /* Peer-disconnect EPIPE on trailing teardown reply must NOT fail clean close.
     * Wait for the following serialized wl_display.delete_id send so we know the compositor
     * has already received and processed the EPIPE reply for wl_callback.done before asserting. */
    harness.failSyncDoneSendWith(TEST_SYNC_EPIPE_ERRNO)
    harness.pushClientBytes(encodeWlMsg(WL_DISPLAY_ID, WL_OP.DISPLAY_SYNC, [WL_SYNC_CALLBACK_ID]))
    await harness.waitSyncDoneSent()
    await harness.waitSyncDeleteIdSent()
    await compositor.raceFatal(Promise.resolve("exited"))
    await compositor.close()
  } finally {
    harness.closePeer()
  }
}

const DEMO_STRIP_TEST_TIMEOUT_MS = 240_000
/** On a cold cache this test first downloads every SDL3, Wink, Tint and Wayland source archive. */
const ARCHIVE_STAGING_TEST_TIMEOUT_MS = 600_000

async function testBuiltSdl3DemosStripDebugAndNameSections(): Promise<void> {
  const demo = await buildSdl3Demo()
  const contractWasm = buildSdl3ContractTestWasm(demo)
  assertNoDebugOrNameCustomSections(demo.studioWasm)
  assertNoDebugOrNameCustomSections(contractWasm)
}

describe("SDL3 Wink unit tests (offline builds, headers, and compositor teardown)", () => {
  test(
    "stageWebGpuSdkHeaders recreates webgpu/webgpu.h from clean output",
    testStageWebGpuHeadersFromCleanDir,
  )
  test(
    "ensureSdlSourceCache enforces WAFFLE_UPSTREAM_ARCHIVE_DIR with complete/missing/corrupt archives",
    testSdlOfflineCompleteMissingAndCorruptArchives,
  )
  test(
    "cold buildWaylandSdk and buildSdl3 fail offline before any network attempt",
    testColdBuildEntrypointsOfflineNetworkTrapped,
    ARCHIVE_STAGING_TEST_TIMEOUT_MS,
  )
  test(
    "compositor final commit rejection fails raceFatal promptly instead of hanging",
    testCompositorFinalCommitRejectionDoesNotHang,
  )
  test(
    "compositor close send failure fails raceFatal promptly instead of hanging",
    testCompositorCloseSendFailureDoesNotHang,
  )
  test(
    "compositor post-close non-disconnect wl_callback.done failure rejects raceFatal promptly",
    testCompositorPostCloseSyncFailureRejectsPromptly,
  )
  test(
    "compositor post-close peer-disconnect EPIPE on trailing reply is suppressed cleanly",
    testCompositorPostCloseDisconnectErrnoIsSuppressed,
  )
  test(
    "built SDL3 demo and contract test .wasm binaries strip name and .debug_* custom sections",
    testBuiltSdl3DemosStripDebugAndNameSections,
    DEMO_STRIP_TEST_TIMEOUT_MS,
  )
})
