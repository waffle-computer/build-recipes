import assert from "node:assert/strict"
import { beforeAll, describe, setDefaultTimeout, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { wasiTarget } from "@waffle-os/runtime/tooling"
import {
  buildWebGpuSdk,
  linkWebGpuGuest,
  sdkDemosDir,
  type BuiltWebGpuSdk,
} from "../scripts/build-sdk.ts"
import { MockGpuService } from "./mock-gpu-service.ts"
import { runWasiWithMockGpu } from "./mock-wasi-runner.ts"

const MAX_WRITE_CHUNK_BYTES = 8 * 1024 * 1024
const STABILITY_RUNS = 3

setDefaultTimeout(120_000)

let sdk: BuiltWebGpuSdk
let guestWasmPath: string

beforeAll(async () => {
  sdk = await buildWebGpuSdk()
  guestWasmPath = linkWebGpuGuest(sdk, {
    target: wasiTarget,
    name: "conformance_guest",
    sources: [join(sdkDemosDir, "conformance_guest.c")],
  })
})

function runScenario(scenario: string): MockGpuService {
  const mock = new MockGpuService()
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
    })
  }
})
