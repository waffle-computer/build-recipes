import assert from "node:assert/strict"
import { beforeAll, describe, setDefaultTimeout, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { WASI_THREADS_TARGET, wasiTarget } from "@waffle-os/runtime/tooling"
import type {
  DisplayGpuBinding,
  DisplayGpuClient,
  DisplaySurface,
  RuntimeLocalListener,
} from "@waffle-os/runtime"
import {
  buildWebGpuSdk,
  linkWebGpuGuest,
  sdkDemosDir,
  type BuiltWebGpuSdk,
} from "../scripts/build-sdk.ts"
import { startMiniWaylandCompositor } from "./browser-e2e-wayland.ts"
import { MockGpuService, WASI_ERRNO, type AppendFaultRule } from "./mock-gpu-service.ts"
import { runThreadedWasiWithMockGpu, runWasiWithMockGpu } from "./mock-wasi-runner.ts"

const MAX_WRITE_CHUNK_BYTES = 8 * 1024 * 1024
const STABILITY_RUNS = 3

setDefaultTimeout(120_000)

let sdk: BuiltWebGpuSdk
let guestWasmPath: string
let waylandEagainWasmPath: string
let threadedGuestWasmPath: string
let threadedWaylandStressWasmPath: string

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
    extraLibs: ["-Wl,--wrap=pthread_mutex_unlock", "-Wl,--wrap=pthread_join"],
  })
  threadedWaylandStressWasmPath = linkWebGpuGuest(sdk, {
    target: WASI_THREADS_TARGET,
    name: "threaded_wayland_stress_guest",
    sources: [join(sdkDemosDir, "threaded_wayland_stress_guest.c")],
    extraLibs: [sdk.targets[WASI_THREADS_TARGET].waylandLib],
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

      test("10. P1 #3 & Gap (b): >16384 unfinished encoder+pass drops reclaim slots + active_pass nesting validation", () => {
        const mock = runScenario("encoder-cycle-nesting")
        const encReleaseCount = countReleasedKind(mock, ["command_encoder"])
        const passReleaseCount = countReleasedKind(mock, [
          "render_pass_encoder",
          "compute_pass_encoder",
        ])
        assert.ok(
          encReleaseCount >= 16502,
          `expected >=16502 published command_encoder releases, got ${encReleaseCount}`,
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

      test("23. wasm32-wasip1-threads multi-Worker WaitAny(-1) unblock (incl. suppressed DEVICE_LOST), encoder sync, reentrant poll, saturated FIFO backpressure", async () => {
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
        assert.ok(res.stdout.includes("THREADED_FIFO_BACKPRESSURE_OK"))
        assert.ok(res.stdout.includes("THREADED_SATURATED_REQ_DEV_DROP_OK"))
        assert.ok(res.stdout.includes("THREADED_PRE_ARRIVAL_OK"))
        assert.ok(res.stdout.includes("THREADED_DISPATCHER_SELF_RELEASE_OK"))
        assert.ok(res.stdout.includes("THREADED_INFLIGHT_MAP_FINAL_DROP_OK"))
        assert.ok(res.stdout.includes("PASS threaded-conformance"))
        assert.equal(
          res.maxConcurrentCompletionReaders,
          1,
          "Sole-reader dispatcher invariant: at most 1 thread may call runtime_gpu.completions()",
        )
        assert.ok(
          mock.stats.maxConcurrentPayloads <= 1,
          `Expected <= 1 concurrent payload under saturated backpressure, saw ${mock.stats.maxConcurrentPayloads}`,
        )
        assert.equal(mock.stats.openCount, 8)
        assert.equal(mock.stats.closeCount, 8)
        assert.equal(
          mock.stats.requestDeviceCalls,
          10,
          "parked RequestDevice cancelled by instance drop must NOT publish adapter.request_device",
        )
        assert.equal(
          countReleasedKind(mock, ["device"]),
          10,
          "all 10 published devices released with zero stranded devices",
        )
        const pipe1Idx = mock.stats.eventOrder.indexOf("compute_pipeline:FIFO_PIPE_1")
        const pipe2Idx = mock.stats.eventOrder.indexOf("compute_pipeline:FIFO_PIPE_2")
        assert.ok(
          pipe1Idx >= 0 && pipe2Idx > pipe1Idx,
          `Expected FIFO_PIPE_1 published strictly before FIFO_PIPE_2, got indices ${pipe1Idx}, ${pipe2Idx}`,
        )
        const map1Idx = mock.stats.eventOrder.indexOf("map_async:FIFO_MAP_1")
        const map2Idx = mock.stats.eventOrder.indexOf("map_async:FIFO_MAP_2")
        assert.ok(
          map1Idx >= 0 && map2Idx > map1Idx,
          `Expected FIFO_MAP_1 published strictly before FIFO_MAP_2, got indices ${map1Idx}, ${map2Idx}`,
        )
      })

      for (const scenario of ["reopen", "blocked"]) {
        test(`threaded last release frees a single connection slot: ${scenario}`, async () => {
          const mock = new MockGpuService()
          const res = await runThreadedWasiWithMockGpu(
            threadedGuestWasmPath,
            ["threaded_conformance_guest", scenario],
            mock,
          )
          assert.equal(res.exitCode, 0, res.stderr)
          assert.ok(res.stdout.includes(`PASS ${scenario}`))
          assert.ok(mock.stats.openCount > 1)
          assert.equal(mock.stats.closeCount, mock.stats.openCount)
          assert.equal(countReleasedKind(mock, ["adapter"]), mock.stats.openCount)
        })
      }

      test("final release joins a nested barrier reader without starting an error callback", async () => {
        const mock = new MockGpuService()
        const res = await runThreadedWasiWithMockGpu(
          threadedGuestWasmPath,
          ["threaded_conformance_guest", "barrier"],
          mock,
        )
        assert.equal(res.exitCode, 0, res.stderr)
        assert.ok(res.stdout.includes("PASS barrier"))
        assert.equal(mock.stats.closeCount, 1)
        assert.equal(countReleasedKind(mock, ["device"]), 1)
      })

      test("24. instance drop retires AllowSpontaneous & rejects post-drop async requests with zero stranded refs", () => {
        const mock = runScenario("instance-drop-retired")
        assert.equal(mock.stats.openCount, 4)
        assert.equal(mock.stats.closeCount, 4, "every instance closed runtime_gpu exactly once")
        assert.equal(
          countReleasedKind(mock, ["device"]),
          1,
          "post-drop WaitAnyOnly & AllowSpontaneous RequestDevice must allocate zero stranded devices",
        )
      })

      test("25. instance drop unwinds retained buffer Pending state for both in-flight & queued maps (including unmap append failure)", () => {
        const mock = runScenario("instance-drop-map-unwind")
        assert.equal(mock.stats.openCount, 1)
        assert.equal(mock.stats.closeCount, 1)

        const failMock = runScenario("instance-drop-map-unmap-fail", {
          callName: "buffer.unmap",
          errno: WASI_ERRNO.EPIPE,
        })
        assert.equal(failMock.stats.openCount, 1)
        assert.equal(failMock.stats.closeCount, 1)
      })

      test("26. sync Create*Pipeline lowering CALL_EXCEPTION isolated from following valid Create*PipelineAsync", () => {
        const mock = runScenario("sync-async-pipeline-isolation")
        assert.equal(mock.stats.closeCount, 1)
        assert.equal(
          countReleasedKind(mock, ["compute_pipeline"]),
          2,
          "sync bad + async good compute pipelines both released cleanly",
        )
        assert.equal(
          countReleasedKind(mock, ["render_pipeline"]),
          2,
          "sync bad + async good render pipelines both released cleanly",
        )
      })

      test("28. mailbox retries a refused frame, waits for credits and throttles a slow compositor", () => {
        const mock = runScenario("mailbox")
        assert.equal(mock.stats.closeCount, 1)
        const acquires = mock.stats.surfaceAcquiresBySurfaceId
        assert.equal(acquires.get(105), 5, "one frame taken at once, two on the second try")
        assert.equal(acquires.get(106), 9, "asked again after each credit until the frame is taken")
        assert.equal(acquires.get(101), 3, "a stuck surface is asked again only after a credit")
        assert.equal(mock.stats.unusableSurfaceTextureReleases, 9)
      })

      test("27. threaded Wayland handles overlapping FIFO polls and flushes mailbox commits before returning", async () => {
        const mock = new MockGpuService()
        const res = await runThreadedWasiWithMockGpu(
          threadedWaylandStressWasmPath,
          ["threaded_wayland_stress_guest"],
          mock,
        )
        assert.equal(
          res.exitCode,
          0,
          `threaded_wayland_stress_guest failed (exit ${res.exitCode}):\nstdout: ${res.stdout}\nstderr: ${res.stderr}`,
        )
        assert.ok(res.stdout.includes("THREADED_WAYLAND_BRIDGE_STRESS_OK"))
        assert.ok(res.stdout.includes("PASS threaded-wayland-stress"))
        assert.equal(
          res.maxConcurrentCompletionReaders,
          1,
          "Sole-reader dispatcher invariant on Wayland threaded stress",
        )
        assert.equal(mock.stats.openCount, 1)
        assert.equal(mock.stats.closeCount, 1)
      })
    })
  }
})

function wlMsg(objectId: number, opcode: number, words: readonly number[]): Uint8Array {
  const total = 8 + words.length * 4
  const out = new Uint8Array(total)
  const dv = new DataView(out.buffer)
  dv.setUint32(0, objectId, true)
  dv.setUint32(4, ((total << 16) | (opcode & 0xffff)) >>> 0, true)
  for (let i = 0; i < words.length; i += 1) {
    dv.setUint32(8 + i * 4, words[i]! >>> 0, true)
  }
  return out
}

function wlRegistryBindMsg(
  registryId: number,
  name: number,
  iface: string,
  newId: number,
): Uint8Array {
  const raw = new TextEncoder().encode(`${iface}\0`)
  const padded = Math.ceil(raw.byteLength / 4) * 4
  const total = 8 + 4 + 4 + padded + 4 + 4
  const out = new Uint8Array(total)
  const dv = new DataView(out.buffer)
  dv.setUint32(0, registryId, true)
  dv.setUint32(4, ((total << 16) | 0) >>> 0, true)
  dv.setUint32(8, name, true)
  dv.setUint32(12, raw.byteLength, true)
  out.set(raw, 16)
  dv.setUint32(16 + padded, 1, true)
  dv.setUint32(20 + padded, newId, true)
  return out
}

function concatBytes(parts: readonly Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.byteLength, 0)
  const out = new Uint8Array(total)
  let off = 0
  for (const part of parts) {
    out.set(part, off)
    off += part.byteLength
  }
  return out
}

function buildWaylandBindStream(): Uint8Array {
  return concatBytes([
    wlMsg(1, 1, [2]),
    wlRegistryBindMsg(2, 1, "wl_compositor", 3),
    wlRegistryBindMsg(2, 3, "waffle_webgpu_manager_v1", 4),
    wlMsg(3, 0, [5]),
    wlMsg(4, 1, [6, 5]),
  ])
}

function buildTwoWindowBindStream(): Uint8Array {
  return concatBytes([
    wlMsg(1, 1, [2]),
    wlRegistryBindMsg(2, 1, "wl_compositor", 3),
    wlRegistryBindMsg(2, 2, "xdg_wm_base", 10),
    wlRegistryBindMsg(2, 3, "waffle_webgpu_manager_v1", 4),
    /* Window 0: wl_surface 5, xdg_surface 11, xdg_toplevel 12, gpu_surface 6 */
    wlMsg(3, 0, [5]),
    wlMsg(10, 2, [11, 5]),
    wlMsg(11, 1, [12]),
    wlMsg(4, 1, [6, 5]),
    /* Window 1: wl_surface 25, xdg_surface 21, xdg_toplevel 22, gpu_surface 26 */
    wlMsg(3, 0, [25]),
    wlMsg(10, 2, [21, 25]),
    wlMsg(21, 1, [22]),
    wlMsg(4, 1, [26, 25]),
  ])
}

function buildWaylandCommitStream(): Uint8Array {
  return concatBytes([
    wlMsg(5, 6, []),
    wlMsg(6, 1, [7, 1, 1, 64, 64]),
    wlMsg(5, 1, [7, 0, 0]),
    wlMsg(5, 6, []),
  ])
}

interface FakeListenerHarness {
  readonly listener: RuntimeLocalListener
  readonly pushChunk: (chunk: Uint8Array) => void
  readonly pushRecvError: (errno: number) => void
  readonly waitForSend: (targetCount?: number) => Promise<void>
}

function createFakeLocalListener(): FakeListenerHarness {
  const channel = new MessageChannel()
  const queued: Array<{ readonly errno: number; readonly data?: Uint8Array }> = []
  let pendingRecvId: number | null = null
  let sendWaiter: (() => void) | null = null
  let sendCount = 0

  const flushRecv = (): void => {
    if (pendingRecvId === null || queued.length === 0) return
    const next = queued.shift()!
    const id = pendingRecvId
    pendingRecvId = null
    channel.port2.postMessage({ op: "reply", id, errno: next.errno, data: next.data })
  }

  channel.port2.onmessage = (event: MessageEvent<{ op: string; id: number }>) => {
    const req = event.data
    if (req.op === "receive") {
      pendingRecvId = req.id
      flushRecv()
      return
    }
    if (req.op === "send") {
      channel.port2.postMessage({ op: "reply", id: req.id, errno: 0, count: 1 })
      sendCount += 1
      if (sendWaiter) {
        const done = sendWaiter
        sendWaiter = null
        done()
      }
    }
  }

  const listener: RuntimeLocalListener = {
    port: channel.port1,
    close: async () => {
      channel.port1.close()
      channel.port2.close()
    },
  } as unknown as RuntimeLocalListener

  queueMicrotask(() => {
    channel.port2.postMessage({ op: "accepted", client: 1 })
  })

  return {
    listener,
    pushChunk(chunk: Uint8Array) {
      queued.push({ errno: 0, data: chunk })
      flushRecv()
    },
    pushRecvError(errno: number) {
      queued.push({ errno })
      flushRecv()
    },
    waitForSend(targetCount = 1): Promise<void> {
      if (sendCount >= targetCount) return Promise.resolve()
      return new Promise((resolve) => {
        const check = () => {
          if (sendCount >= targetCount) resolve()
          else sendWaiter = check
        }
        sendWaiter = check
      })
    },
  }
}

/** How long close() waits here for a client that never ends. */
const LIVE_CLIENT_WAIT_MS = 50
/** Long enough that everything else in close() is done. */
const CLIENT_END_DELAY_MS = 50

describe("MiniWaylandCompositor shutdown disposal & error propagation", () => {
  test("disposes live binding left active when close() runs", async () => {
    const harness = createFakeLocalListener()
    let disposeCalls = 0
    const binding: DisplayGpuBinding = {
      id: 42,
      resizeGeneration: 1,
      commit: async () => {},
      abandon: async () => {},
      dispose: async () => {
        disposeCalls += 1
      },
    }
    const controller = new AbortController()
    const compositor = startMiniWaylandCompositor(
      harness.listener,
      {} as DisplaySurface,
      async () => ({
        pid: 1,
        generation: 1,
        signal: controller.signal,
        bind: async () => binding,
      }),
    )

    harness.pushChunk(buildWaylandBindStream())
    await harness.waitForSend()
    await compositor.close()
    assert.equal(disposeCalls, 1, "live binding left at close() must have dispose() invoked once")
  })

  test("surfaces a failing commit() racing close() instead of hiding the rejection", async () => {
    const harness = createFakeLocalListener()
    let rejectCommit!: (error: Error) => void
    let markCommitStarted!: () => void
    const commitStarted = new Promise<void>((resolve) => {
      markCommitStarted = resolve
    })
    const commitGate = new Promise<void>((_resolve, reject) => {
      rejectCommit = reject
    })
    let disposeCalls = 0
    const binding: DisplayGpuBinding = {
      id: 43,
      resizeGeneration: 1,
      commit: async () => {
        markCommitStarted()
        await commitGate
      },
      abandon: async () => {},
      dispose: async () => {
        disposeCalls += 1
      },
    }
    const controller = new AbortController()
    const compositor = startMiniWaylandCompositor(
      harness.listener,
      {} as DisplaySurface,
      async () => ({
        pid: 1,
        generation: 1,
        signal: controller.signal,
        bind: async () => binding,
      }),
    )

    harness.pushChunk(concatBytes([buildWaylandBindStream(), buildWaylandCommitStream()]))
    await commitStarted

    const closePromise = compositor.close()
    rejectCommit(new Error("Simulated GPU commit failure during close"))
    await assert.rejects(closePromise, /Simulated GPU commit failure during close/)
    assert.equal(disposeCalls, 1, "active binding was still disposed during close()")
  })

  test("propagates non-EOF receive errno before close() as fatal error", async () => {
    const harness = createFakeLocalListener()
    const controller = new AbortController()
    const compositor = startMiniWaylandCompositor(
      harness.listener,
      {} as DisplaySurface,
      async () => ({
        pid: 1,
        generation: 1,
        signal: controller.signal,
        bind: async () => ({
          id: 44,
          resizeGeneration: 1,
          commit: async () => {},
          abandon: async () => {},
          dispose: async () => {},
        }),
      }),
    )

    harness.pushRecvError(5)
    await assert.rejects(compositor.waitForFrame(1), /Wayland socket receive failed with errno 5/)
    await assert.rejects(compositor.close(), /Wayland socket receive failed with errno 5/)
  })

  test("rejects ECONNRESET when a second window is still active after closing window 0", async () => {
    const harness = createFakeLocalListener()
    const controller = new AbortController()
    let bindSeq = 50
    const compositor = startMiniWaylandCompositor(
      harness.listener,
      [{} as DisplaySurface, {} as DisplaySurface],
      async () => ({
        pid: 1,
        generation: 1,
        signal: controller.signal,
        bind: async () => ({
          id: bindSeq++,
          resizeGeneration: 1,
          commit: async () => {},
          abandon: async () => {},
          dispose: async () => {},
        }),
      }),
    )

    harness.pushChunk(buildTwoWindowBindStream())
    /* Wait until both window bound events are sent */
    await harness.waitForSend(5)
    compositor.sendClose(0)
    await harness.waitForSend(6)
    /* ECONNRESET while window 1 is still active MUST NOT be treated as benign EOF */
    const WASI_ECONNRESET = 15
    harness.pushRecvError(WASI_ECONNRESET)
    await assert.rejects(
      compositor.waitForFrame(1, 1),
      /Wayland socket receive failed with errno 15/,
    )
    await assert.rejects(compositor.close(), /Wayland socket receive failed with errno 15/)
  })

  test("surfaces live-client binding disposal failure when client signal is not aborted", async () => {
    const harness = createFakeLocalListener()
    const controller = new AbortController()
    const compositor = startMiniWaylandCompositor(
      harness.listener,
      {} as DisplaySurface,
      async () => ({
        pid: 1,
        generation: 1,
        signal: controller.signal,
        bind: async () => ({
          id: 60,
          resizeGeneration: 1,
          commit: async () => {},
          abandon: async () => {},
          dispose: async () => {
            throw new Error("GPU binding or frame unavailable")
          },
        }),
      }),
      LIVE_CLIENT_WAIT_MS,
    )

    harness.pushChunk(buildWaylandBindStream())
    await harness.waitForSend(4)
    /* Client signal is STILL LIVE (not aborted) -> close() MUST reject instead of suppressing! */
    await assert.rejects(compositor.close(), /GPU binding or frame unavailable/)
  })

  test("suppresses teardown binding revocation only when client signal is already aborted", async () => {
    const harness = createFakeLocalListener()
    const controller = new AbortController()
    const compositor = startMiniWaylandCompositor(
      harness.listener,
      {} as DisplaySurface,
      async () => ({
        pid: 1,
        generation: 1,
        signal: controller.signal,
        bind: async () => ({
          id: 61,
          resizeGeneration: 1,
          commit: async () => {},
          abandon: async () => {},
          dispose: async () => {
            throw new Error("GPU binding or frame unavailable")
          },
        }),
      }),
    )

    harness.pushChunk(buildWaylandBindStream())
    await harness.waitForSend(4)
    controller.abort()
    await compositor.close()
  })

  test("suppresses teardown binding revocation when client signal aborts after sealed unbind reply before close()", async () => {
    const harness = createFakeLocalListener()
    const controller = new AbortController()
    const compositor = startMiniWaylandCompositor(
      harness.listener,
      {} as DisplaySurface,
      async () => ({
        pid: 1,
        generation: 1,
        signal: controller.signal,
        bind: async () => ({
          id: 62,
          resizeGeneration: 1,
          commit: async () => {},
          abandon: async () => {},
          dispose: async () => {
            throw new Error("GPU binding or frame unavailable")
          },
        }),
      }),
    )

    harness.pushChunk(buildWaylandBindStream())
    await harness.waitForSend(4)
    /* Guest sends GPU_SURF_DESTROY after runtime_gpu.close() sealed the worker owner,
       so gpuUnbind rejects before ServiceMessageType.closed aborts client.signal. */
    harness.pushChunk(wlMsg(6, 0, []))
    await harness.waitForSend(5)
    controller.abort()
    await compositor.close()
  })

  test("suppresses teardown binding revocation when client signal aborts only after close() was called", async () => {
    const harness = createFakeLocalListener()
    const controller = new AbortController()
    const compositor = startMiniWaylandCompositor(
      harness.listener,
      {} as DisplaySurface,
      async () => ({
        pid: 1,
        generation: 1,
        signal: controller.signal,
        bind: async () => ({
          id: 62,
          resizeGeneration: 1,
          commit: async () => {},
          abandon: async () => {},
          dispose: async () => {
            throw new Error("GPU binding or frame unavailable")
          },
        }),
      }),
    )

    harness.pushChunk(buildWaylandBindStream())
    await harness.waitForSend(4)
    /* Guest sends GPU_SURF_DESTROY after runtime_gpu.close() sealed the worker owner,
       so gpuUnbind rejects before ServiceMessageType.closed aborts client.signal,
       which the page can hear after the guest's exit. */
    harness.pushChunk(wlMsg(6, 0, []))
    await harness.waitForSend(5)
    const closed = compositor.close()
    setTimeout(() => controller.abort(), CLIENT_END_DELAY_MS)
    await closed
  })

  test("surfaces deferred binding disposal error if client stays live and commits another frame before aborting", async () => {
    const harness = createFakeLocalListener()
    const controller = new AbortController()
    let bindSeq = 70
    const gpuClient: DisplayGpuClient = {
      pid: 1,
      generation: 1,
      signal: controller.signal,
      bind: async () => {
        const id = bindSeq++
        return {
          id,
          resizeGeneration: 1,
          commit: async () => {},
          abandon: async () => {},
          dispose: async () => {
            if (id === 70) throw new Error("GPU binding or frame unavailable")
          },
        }
      },
    }
    const compositor = startMiniWaylandCompositor(
      harness.listener,
      [{} as DisplaySurface, {} as DisplaySurface],
      async () => gpuClient,
    )

    harness.pushChunk(buildTwoWindowBindStream())
    await harness.waitForSend(5)
    /* Window 0 destroys gpu_surface 6 and its dispose() fails unexpectedly while live */
    harness.pushChunk(wlMsg(6, 0, []))
    await harness.waitForSend(6)
    /* Window 1 stays live and commits a frame (wl_surface 25, gpu_surface 26) */
    harness.pushChunk(
      concatBytes([
        wlMsg(25, 6, []),
        wlMsg(26, 1, [37, 1, 1, 64, 64]),
        wlMsg(25, 1, [37, 0, 0]),
        wlMsg(25, 6, []),
      ]),
    )
    await assert.rejects(compositor.waitForFrame(1, 1), /GPU binding or frame unavailable/)
    /* Even if client.signal later aborts on process exit, the live-client failure stays fatal */
    controller.abort()
    await assert.rejects(compositor.close(), /GPU binding or frame unavailable/)
  })
})
