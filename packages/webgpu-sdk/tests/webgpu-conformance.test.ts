import assert from "node:assert/strict"
import { beforeAll, describe, setDefaultTimeout, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { WASI_THREADS_TARGET, wasiTarget } from "@waffle-os/runtime/tooling"
import {
  buildWebGpuSdk,
  linkWebGpuGuest,
  sdkDemosDir,
  type BuiltWebGpuSdk,
} from "../scripts/build-sdk.ts"
import { MockGpuService, WASI_ERRNO, type AppendFaultRule } from "./mock-gpu-service.ts"
import { runThreadedWasiWithMockGpu, runWasiWithMockGpu } from "./mock-wasi-runner.ts"

const MAX_WRITE_CHUNK_BYTES = 8 * 1024 * 1024
const STABILITY_RUNS = 3

setDefaultTimeout(120_000)

let sdk: BuiltWebGpuSdk
let guestWasmPath: string
let waylandEagainWasmPath: string
let threadedGuestWasmPath: string

beforeAll(async () => {
  sdk = await buildWebGpuSdk()
  guestWasmPath = linkWebGpuGuest(sdk, {
    target: wasiTarget,
    name: "conformance_guest",
    sources: [join(sdkDemosDir, "conformance_guest.c")],
  })
  waylandEagainWasmPath = linkWebGpuGuest(sdk, {
    target: wasiTarget,
    name: "wayland_eagain_guest",
    sources: [join(sdkDemosDir, "wayland_eagain_guest.c")],
    extraLibs: [sdk.targets[wasiTarget].waylandLib],
  })
  threadedGuestWasmPath = linkWebGpuGuest(sdk, {
    target: WASI_THREADS_TARGET,
    name: "threaded_conformance_guest",
    sources: [join(sdkDemosDir, "threaded_conformance_guest.c")],
  })
})

function runScenario(scenario: string, appendFault?: AppendFaultRule): MockGpuService {
  const mock = new MockGpuService(appendFault ? { appendFault } : undefined)
  const result = runWasiWithMockGpu(guestWasmPath, ["conformance_guest", scenario], mock.imports())
  assert.equal(
    result.exitCode,
    0,
    `Scenario "${scenario}" exited ${result.exitCode}:\nstdout: ${result.stdout}\nstderr: ${result.stderr}`,
  )
  assert.ok(result.stdout.includes(`PASS ${scenario}`), `Missing PASS marker for ${scenario}`)
  assert.equal(
    mock.stats.zeroPayloadHandleCalls,
    0,
    "Client must NEVER call runtime_gpu.payload() on a zero handle",
  )
  assert.ok(
    mock.stats.maxConcurrentPayloads <= 1,
    `Expected <= 1 concurrent payload in arena, saw ${mock.stats.maxConcurrentPayloads}`,
  )
  assert.ok(
    mock.stats.maxWireInflight <= 64,
    `Expected <= 64 wire in-flight tokens, saw ${mock.stats.maxWireInflight}`,
  )
  return mock
}

function assertOrderingInvariants(mock: MockGpuService): void {
  const encodeIndex = mock.stats.eventOrder.findIndex((e) => e.startsWith("encode:"))
  const passReleaseIndex = mock.stats.eventOrder.findIndex((e) =>
    e.startsWith("release:render_pass_encoder:"),
  )
  assert.ok(encodeIndex >= 0, "missing 0x1001 encode")
  assert.ok(passReleaseIndex > encodeIndex, "0x1000 pass release must happen AFTER 0x1001 encode")
  const passReleases = mock.stats.releasedHandles.filter((h) => h.kind === "render_pass_encoder")
  assert.equal(
    passReleases.length,
    1,
    "dropped unfinished encoder must NOT emit 0x1000 for unpublished pass",
  )
  assert.ok(
    mock.stats.releasedHandles.every((h) => !(h.id === 1 && h.generation === 1)),
    "root instance (1,1) must be exempt from 0x1000 release",
  )
}

function verifyBc3LayerBytes(data: Uint8Array, z: number): void {
  for (let row = 0; row < 512; row += 1) {
    const base = (z * 512 + row) * 8192
    for (let x = 0; x < 8192; x += 1) {
      const expected = ((z + 1) * 53 + row * 19 + (x & 0x3f)) & 0xff
      if (data[base + x] !== expected) {
        assert.fail(
          `BC3 array byte mismatch at z=${z}, row=${row}, x=${x}: got ${data[base + x]}, expected ${expected}`,
        )
      }
    }
  }
}

function countReleasedKind(mock: MockGpuService, kinds: readonly string[]): number {
  let count = 0
  for (const h of mock.stats.releasedHandles) {
    if (kinds.includes(h.kind)) count += 1
  }
  return count
}

function verifyBc3ReconstructedTextures(mock: MockGpuService): void {
  assert.equal(mock.stats.textures.length, 2, "expected 2 BC3 textures")

  const tex1 = mock.stats.textures[0]!
  assert.equal(tex1.width, 4096)
  assert.equal(tex1.height, 4096)
  assert.equal(tex1.tiles.length, 2, "16 MiB BC3 4096x4096 must split into exactly 2 tiles")
  assert.deepEqual(tex1.tiles[0], {
    originX: 0,
    originY: 0,
    originZ: 0,
    width: 4096,
    height: 2048,
    depth: 1,
    bytesPerRow: 16384,
    rowsPerImage: 512,
    byteLength: 8 * 1024 * 1024,
  })
  assert.deepEqual(tex1.tiles[1], {
    originX: 0,
    originY: 2048,
    originZ: 0,
    width: 4096,
    height: 2048,
    depth: 1,
    bytesPerRow: 16384,
    rowsPerImage: 512,
    byteLength: 8 * 1024 * 1024,
  })
  assert.equal(tex1.data.byteLength, 16 * 1024 * 1024)
  for (let row = 0; row < 1024; row += 1) {
    const base = row * 16384
    for (let x = 0; x < 16384; x += 1) {
      const expected = ((row * 73) ^ (x * 13) ^ (row >>> 4)) & 0xff
      if (tex1.data[base + x] !== expected) {
        assert.fail(
          `BC3 4096x4096 byte mismatch at blockRow=${row}, x=${x}: got ${tex1.data[base + x]}, expected ${expected}`,
        )
      }
    }
  }

  const tex2 = mock.stats.textures[1]!
  assert.equal(tex2.width, 2048)
  assert.equal(tex2.height, 2048)
  assert.equal(tex2.depth, 3)
  assert.equal(tex2.tiles.length, 3, "3-layer 2048x2048 BC3 emits 1 tile per layer")
  for (let z = 0; z < 3; z += 1) {
    assert.equal(tex2.tiles[z]!.originZ, z)
    assert.equal(tex2.tiles[z]!.originY, 0)
    assert.equal(tex2.tiles[z]!.height, 2048)
    verifyBc3LayerBytes(tex2.data, z)
  }
}

function verifyWriteTextureOffsetAndShortRow(mock: MockGpuService): void {
  assert.equal(mock.stats.textures.length, 2, "expected 2 textures (4x4 BC3 + 1000x2050 RGBA8)")
  const bc3 = mock.stats.textures[0]!
  assert.equal(bc3.tiles.length, 1, "16 MiB source with offset 16 MiB - 16 emits 1 single tile")
  assert.equal(bc3.tiles[0]!.byteLength, 16, "single 4x4 BC3 block must be exactly 16 bytes")
  for (let i = 0; i < 16; i += 1) {
    assert.equal(bc3.data[i], (0xa0 + i) & 0xff, `BC3 offset byte mismatch at ${i}`)
  }

  const rgba = mock.stats.textures[1]!
  assert.equal(rgba.width, 1000)
  assert.equal(rgba.height, 2050)
  assert.equal(
    rgba.tiles.length,
    2,
    "short final row >8 MiB write emits 2 tiles; insufficient buffer emits 0 extra tiles",
  )
  assert.ok(mock.stats.maxWriteTextureChunk <= MAX_WRITE_CHUNK_BYTES)
  for (let y = 0; y < 2050; y += 1) {
    const rowOff = y * 4000
    for (let x = 0; x < 4000; x += 1) {
      const expected = ((y * 37) ^ (x * 11)) & 0xff
      if (rgba.data[rowOff + x] !== expected) {
        assert.fail(
          `RGBA short-final-row mismatch at y=${y}, x=${x}: got ${rgba.data[rowOff + x]}, expected ${expected}`,
        )
      }
    }
  }
}

const APPEND_FAIL_CASES = [
  {
    scenario: "append-fail-adapter",
    callName: "instance.request_adapter",
    errno: WASI_ERRNO.EPIPE,
  },
  { scenario: "append-fail-device", callName: "adapter.request_device", errno: WASI_ERRNO.ENOBUFS },
  { scenario: "append-fail-map", callName: "buffer.map_async", errno: WASI_ERRNO.EPIPE },
  {
    scenario: "append-fail-comp",
    callName: "shader_module.get_compilation_info",
    errno: WASI_ERRNO.ENOBUFS,
  },
  {
    scenario: "append-fail-work",
    callName: "queue.on_submitted_work_done",
    errno: WASI_ERRNO.EPIPE,
  },
] as const

describe("libwaffle-webgpu.a W1-B conformance suite", () => {
  test("headless guest linked against libwaffle-webgpu.a has zero Wayland imports", () => {
    const mod = new WebAssembly.Module(readFileSync(guestWasmPath))
    const imports = WebAssembly.Module.imports(mod)
    assert.ok(imports.some((entry) => entry.module === "runtime_gpu" && entry.name === "open"))
    assert.ok(
      imports.every((entry) => !entry.module.includes("net") && !entry.name.includes("wayland")),
      `Unexpected Wayland/socket import in headless WebGPU guest: ${JSON.stringify(imports)}`,
    )
  })

  for (let run = 1; run <= STABILITY_RUNS; run += 1) {
    describe(`stability pass ${run}/${STABILITY_RUNS}`, () => {
      test("1. uploads, mappedAtCreation 0x1003, chunked writeBuffer, tiled writeTexture, MAP_WRITE >512KiB refusal", () => {
        const mock = runScenario("uploads")
        assert.equal(mock.stats.unmapWritesCalls, 1, "expected 0x1003 unmap writes")
        assert.equal(
          mock.stats.writeBufferCalls,
          2,
          "10 MiB writeBuffer must split into 2 <=8 MiB chunks",
        )
        assert.ok(mock.stats.maxWriteBufferChunk <= MAX_WRITE_CHUNK_BYTES)
        assert.ok(
          mock.stats.writeTextureCalls >= 2,
          "10 MiB writeTexture must split into >=2 tiles",
        )
        assert.ok(mock.stats.maxWriteTextureChunk <= MAX_WRITE_CHUNK_BYTES)
        assert.equal(
          mock.stats.mapAsyncCalls,
          0,
          ">512 KiB MAP_WRITE must fail before wire submission",
        )
      })

      test("2. readback slicing (<=512KiB, >1MiB, two simultaneous >512KiB, nonzero offset+4B tail, remap)", () => {
        const mock = runScenario("readback")
        assert.ok(
          mock.stats.mapAsyncCalls >= 11,
          `expected >=11 sliced map calls, got ${mock.stats.mapAsyncCalls}`,
        )
        assert.equal(mock.stats.maxConcurrentPayloads, 1)
      })

      test("3. mixed payload queue + delayed draining + both cancellation orders (payload:null & late non-null)", () => {
        const mock = runScenario("payload-queue")
        assert.equal(mock.stats.maxConcurrentPayloads, 1)
        assert.equal(mock.stats.zeroPayloadHandleCalls, 0)
        assert.ok(mock.stats.payloadCalls >= 5)
      })

      test("4. refcounting (non-final Release succeeds vs final Release mid-slice cancels + drains)", () => {
        const mock = runScenario("refcount")
        assert.equal(mock.stats.maxConcurrentPayloads, 1)
        assert.equal(
          mock.stats.mapAsyncCalls,
          3,
          "2 slices for first buffer + 1 aborted slice for second",
        )
      })

      test("5. ordering & retention (pass release after 0x1001, dropped unfinished encoder, root (1,1) exempt)", () => {
        const mock = runScenario("ordering")
        assertOrderingInvariants(mock)
      })

      test("6. 65 WaitAnyOnly + TimedWaitAny caps + ProcessEvents/Spontaneous + error scopes + scoped device loss + closed", () => {
        const mock = runScenario("futures")
        assert.equal(mock.stats.openCount, 2, "two instances opened lazily")
        assert.equal(mock.stats.closeCount, 2, "both instances closed runtime_gpu exactly once")
        assert.equal(mock.stats.maxWireInflight, 64, "65 submissions must cap wire in-flight at 64")
      })

      test("7. non-blocking acquire Timeout backpressure (Window A held while B renders + A resize + A resume)", () => {
        const mock = runScenario("backpressure")
        assert.equal(
          mock.stats.unusableSurfaceTextureReleases,
          2,
          "both Timeout acquires must immediately release unusable wire texture handles",
        )
        assert.equal(
          mock.stats.surfacePresentsBySurfaceId.get(102),
          3,
          "Window B must present 3 frames while A held",
        )
        assert.equal(
          mock.stats.surfacePresentsBySurfaceId.get(101),
          3,
          "Window A must present before/after resize & resume",
        )
        assert.equal(
          mock.stats.surfaceAcquiresBySurfaceId.get(101),
          5,
          "second Timeout on A while awaiting_credit must NOT send a redundant acquire wire op",
        )
      })

      test("8. P1 #1: negative append failure (-EPIPE / -ENOBUFS) single cancellation, single cleanup, exact single close()", () => {
        for (const item of APPEND_FAIL_CASES) {
          const mock = runScenario(item.scenario, {
            callName: item.callName,
            errno: item.errno,
          })
          assert.equal(
            mock.stats.closeCount,
            1,
            `${item.scenario} must call runtime_gpu.close() exactly once`,
          )
        }
      })

      test("9. P1 #2: child-last teardown after root instance release", () => {
        const mock = runScenario("child-last-teardown")
        assert.equal(mock.stats.openCount, 1)
        assert.equal(mock.stats.closeCount, 1, "runtime closed once when last child releases")
        assert.ok(
          countReleasedKind(mock, ["adapter"]) > 0,
          "adapter released cleanly after instance release",
        )
        assert.ok(
          countReleasedKind(mock, ["device"]) > 0,
          "device released cleanly after instance release",
        )
      })

      test("10. P1 #3 & Gap (b): >4096 unfinished encoder+pass drops reclaim slots + active_pass nesting validation", () => {
        const mock = runScenario("encoder-cycle-nesting")
        const encReleaseCount = countReleasedKind(mock, ["command_encoder"])
        const passReleaseCount = countReleasedKind(mock, [
          "render_pass_encoder",
          "compute_pass_encoder",
        ])
        assert.ok(
          encReleaseCount >= 4202,
          `expected >=4202 published command_encoder releases, got ${encReleaseCount}`,
        )
        assert.equal(
          passReleaseCount,
          0,
          "unpublished passes on dropped/errored encoders must NEVER emit 0x1000",
        )
        assert.equal(
          mock.stats.encodeCalls,
          0,
          "invalid active_pass nesting must NEVER emit 0x1001 to host",
        )
      })

      test("11. P1 #4: single-batch [workDone, mapAsync] nested wgpuDeviceGetLimits without deadlock + WASI ENOBUFS retry", () => {
        const mock = runScenario("nested-batch-callback")
        assert.equal(mock.stats.closeCount, 1)
      })

      test("12. P1 #5: 5,000 sequential completions recycle future slots with bounded capacity & repeated WaitAny", () => {
        const mock = runScenario("futures-recycling")
        assert.equal(mock.stats.closeCount, 1)
      })

      test("13. P1 #6: device A destroy invalidates mappedAtCreation writebacks; sibling device B readback succeeds", () => {
        const mock = runScenario("device-destroy-writeback")
        assert.equal(
          mock.stats.unmapWritesCalls,
          0,
          "zero 0x1003 emitted for destroyed device A buffers",
        )
        assert.equal(mock.stats.closeCount, 1)
      })

      test("14. P1 #7: strict webgpu.h Read/Write/GetMappedRange rules, alignment, partial WHOLE_MAP_SIZE, SIZE_MAX guard", () => {
        const mock = runScenario("mapped-range-rules")
        assert.equal(mock.stats.closeCount, 1)
      })

      test("15. P1 #8: block-compressed 4096x4096 (16 MiB) + 3-layer BC3 writeTexture exact bytes and tile coordinates", () => {
        const mock = runScenario("bc3-tiled-upload")
        verifyBc3ReconstructedTextures(mock)
      })

      test("16. P1 #9 & Gap (a): checked Create*PipelineAsync validation errors + DeviceLost NULL pointer rules", () => {
        const mock = runScenario("async-pipelines-device-lost")
        assert.equal(
          countReleasedKind(mock, ["compute_pipeline"]),
          2,
          "both valid (user-released) and invalid (auto-released) compute pipelines release cleanly",
        )
        assert.equal(
          countReleasedKind(mock, ["render_pipeline"]),
          2,
          "both valid (user-released) and invalid (auto-released) render pipelines release cleanly",
        )
      })

      test("17. P1 #10: Wayland commit boundary & non-blocking EAGAIN flush recovery (surface.c + real wayland_surface.c)", () => {
        const mock = runScenario("wayland-commit-eagain")
        assert.equal(mock.stats.closeCount, 1)

        const wlMock = new MockGpuService()
        const wlRes = runWasiWithMockGpu(
          waylandEagainWasmPath,
          ["wayland_eagain_guest"],
          wlMock.imports(),
        )
        assert.equal(
          wlRes.exitCode,
          0,
          `wayland_eagain_guest failed:\nstdout: ${wlRes.stdout}\nstderr: ${wlRes.stderr}`,
        )
        assert.ok(wlRes.stdout.includes("PASS wayland-eagain-unit"))
      })

      test("18. immediate wgpuInstanceRelease retires in-flight & ready WaitAnyOnly RequestAdapter with exact single close()", () => {
        const mock = runScenario("instance-drop-waitany")
        assert.equal(mock.stats.openCount, 2, "two instances opened")
        assert.equal(mock.stats.closeCount, 2, "each instance closed runtime_gpu exactly once")
        assert.equal(
          countReleasedKind(mock, ["adapter"]),
          2,
          "both in-flight and ready-but-undelivered adapters released cleanly",
        )
      })

      test("19. detached DeviceLost in WaitAny & ProcessEvents passes NULL after prior callback releases last device ref", () => {
        const mock = runScenario("device-lost-ordering")
        assert.equal(mock.stats.openCount, 2)
        assert.equal(mock.stats.closeCount, 2)
      })

      test("20. pipelined Create*PipelineAsync attributes lowering CALL_EXCEPTION (duplicate constant keys) without misattribution", () => {
        const mock = runScenario("async-pipeline-lowering-exc")
        assert.equal(mock.stats.closeCount, 1)
        assert.equal(
          countReleasedKind(mock, ["compute_pipeline"]),
          2,
          "failed + valid pipelined compute pipelines both released",
        )
        assert.equal(
          countReleasedKind(mock, ["render_pipeline"]),
          2,
          "failed + valid pipelined render pipelines both released",
        )
      })

      test("21. writeTexture nonzero offset (>8 MiB buffer), tight short final row, and insufficient buffer rejection", () => {
        const mock = runScenario("write-texture-offset-short-row")
        verifyWriteTextureOffsetAndShortRow(mock)
        assert.equal(mock.stats.closeCount, 1)
      })

      test("22. >16 ready futures in single WaitAny delivered via bounded stack batches", () => {
        const mock = runScenario("wait-any-multi-batch")
        assert.equal(mock.stats.closeCount, 1)
      })

      test("23. wasm32-wasip1-threads multi-Worker WaitAny(-1) unblock, concurrent encoder sync, reentrant Wayland poll", async () => {
        const mock = new MockGpuService()
        const res = await runThreadedWasiWithMockGpu(
          threadedGuestWasmPath,
          ["threaded_conformance_guest"],
          mock,
        )
        assert.equal(
          res.exitCode,
          0,
          `threaded_conformance_guest failed (exit ${res.exitCode}):\nstdout: ${res.stdout}\nstderr: ${res.stderr}`,
        )
        assert.ok(res.stdout.includes("THREADED_WAITANY_UNBLOCK_OK"))
        assert.ok(res.stdout.includes("THREADED_ENCODER_SYNC_OK"))
        assert.ok(res.stdout.includes("THREADED_REENTRANT_POLL_OK"))
        assert.ok(res.stdout.includes("PASS threaded-conformance"))
        assert.equal(mock.stats.openCount, 3)
        assert.equal(mock.stats.closeCount, 3)
      })
    })
  }
})
