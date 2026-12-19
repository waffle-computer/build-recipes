import assert from "node:assert/strict"
import type { MockGpuImports } from "./mock-wasi-runner.ts"
import {
  callByOpcode,
  encodeCompletionBytes,
  encodeMockAdapterInfoPayload,
  encodeMockCompilationInfoPayload,
  encodeMockFeatureListPayload,
  encodeMockHasFeaturePayload,
  encodeMockLimitsPayload,
  encodeMockSurfaceCapabilitiesPayload,
  gpuEnum,
  OBJECT_KIND_BY_NUM,
  readRecordHeader,
  streamMetadata,
  WireCursor,
  type StreamCallSpec,
  type WireHandle,
} from "./wire-codec.ts"

const WIRE_OP = {
  RELEASE: 0x1000,
  ENCODE: 0x1001,
  RENDER_BUNDLE: 0x1002,
  BUFFER_UNMAP_WRITES: 0x1003,
} as const

/** Canonical WASI Preview1 negative errno return values. */
export const WASI_ERRNO = {
  EAGAIN: -6,
  EBADF: -8,
  EBUSY: -10,
  EINVAL: -28,
  EMFILE: -33,
  ENOBUFS: -42,
  EPIPE: -64,
} as const

/** Its frames are shown as soon as they are presented. */
const SURFACE_SHOWN_AT_ONCE = 104
/** Refuses each frame after the first this often, with a credit beside every refusal. */
const SURFACE_REFUSALS_PER_FRAME = new Map([
  [105, 1],
  [106, 3],
])

const MOCK_LIMITS = {
  MAX_LOGICAL_BYTES: 16 * 1024 * 1024,
  MAX_WIRE_INFLIGHT: 64,
  WHOLE_MAP_SIZE: 0xffffffffffffffffn,
} as const

interface HandleRecord {
  generation: number
  kind: string
  live: boolean
}

interface MockBuffer {
  readonly handle: WireHandle
  readonly deviceKey: string
  readonly size: number
  readonly data: Uint8Array
  label: string
  mappedForWrite: boolean
  pendingCancelToken: number | null
}

export interface RecordedTextureTile {
  readonly originX: number
  readonly originY: number
  readonly originZ: number
  readonly width: number
  readonly height: number
  readonly depth: number
  readonly bytesPerRow: number
  readonly rowsPerImage: number
  readonly byteLength: number
}

export interface MockTextureRecord {
  readonly handle: WireHandle
  readonly width: number
  readonly height: number
  readonly depth: number
  readonly format: number
  readonly blockWidth: number
  readonly blockHeight: number
  readonly bytesPerBlock: number
  readonly data: Uint8Array
  readonly tiles: RecordedTextureTile[]
}

interface MockSurface {
  readonly handle: WireHandle
  readonly surfaceId: number
  hasCredit: boolean
  presentCount: number
  refusals: number
}

interface MockPayloadSlot {
  readonly id: number
  readonly generation: number
  readonly bytes: Uint8Array
  consumed: boolean
}

interface ErrorScopeEntry {
  errorType: "no_error" | "validation"
  message: string
}

export interface MockGpuStats {
  openCount: number
  closeCount: number
  appendCalls: number
  maxWireInflight: number
  maxConcurrentPayloads: number
  payloadCalls: number
  zeroPayloadHandleCalls: number
  mapAsyncCalls: number
  requestDeviceCalls: number
  unmapWritesCalls: number
  unmapWritesByDevice: Map<string, number>
  writeBufferCalls: number
  maxWriteBufferChunk: number
  writeTextureCalls: number
  maxWriteTextureChunk: number
  encodeCalls: number
  releaseCalls: number
  releasedHandles: Array<{ kind: string; id: number; generation: number }>
  eventOrder: string[]
  surfaceAcquiresBySurfaceId: Map<number, number>
  surfacePresentsBySurfaceId: Map<number, number>
  unusableSurfaceTextureReleases: number
  textures: MockTextureRecord[]
}

export interface AppendFaultRule {
  readonly callName: string
  readonly errno: number
}

function handleKey(h: WireHandle): string {
  return `${h.id}:${h.generation}`
}

function textureBlockDims(format: number): { bw: number; bh: number; bpb: number } {
  const bc3 = gpuEnum("enum.texture_format", "BC3_RGBA_unorm")
  const bc3Srgb = gpuEnum("enum.texture_format", "BC3_RGBA_unorm_srgb")
  const bc1 = gpuEnum("enum.texture_format", "BC1_RGBA_unorm")
  const bc7 = gpuEnum("enum.texture_format", "BC7_RGBA_unorm")
  if (format === bc3 || format === bc3Srgb || format === bc7) {
    return { bw: 4, bh: 4, bpb: 16 }
  }
  if (format === bc1) {
    return { bw: 4, bh: 4, bpb: 8 }
  }
  return { bw: 1, bh: 1, bpb: 4 }
}

export class MockGpuService {
  readonly stats: MockGpuStats = {
    openCount: 0,
    closeCount: 0,
    appendCalls: 0,
    maxWireInflight: 0,
    maxConcurrentPayloads: 0,
    payloadCalls: 0,
    zeroPayloadHandleCalls: 0,
    mapAsyncCalls: 0,
    requestDeviceCalls: 0,
    unmapWritesCalls: 0,
    unmapWritesByDevice: new Map(),
    writeBufferCalls: 0,
    maxWriteBufferChunk: 0,
    writeTextureCalls: 0,
    maxWriteTextureChunk: 0,
    encodeCalls: 0,
    releaseCalls: 0,
    releasedHandles: [],
    eventOrder: [],
    surfaceAcquiresBySurfaceId: new Map(),
    surfacePresentsBySurfaceId: new Map(),
    unusableSurfaceTextureReleases: 0,
    textures: [],
  }

  #memory: WebAssembly.Memory | null = null
  #connId = 0
  #closed = false
  #lastToken = 0
  #inflightTokens = new Set<number>()
  #handles = new Map<number, HandleRecord>()
  #buffers = new Map<string, MockBuffer>()
  #textures = new Map<string, MockTextureRecord>()
  #surfaces = new Map<string, MockSurface>()
  #unusableSurfaceTexKeys = new Set<string>()
  #shaderLabels = new Map<string, string>()
  #deviceScopes = new Map<string, ErrorScopeEntry[]>()
  #suppressDeviceLostKeys = new Set<string>()
  #replies: Array<{ readonly token: number; readonly bytes: Uint8Array }> = []
  #heldBatchReplies: Array<{ readonly token: number; readonly bytes: Uint8Array }> = []
  #holdingBatch = false
  #payloads: MockPayloadSlot[] = []
  #nextPayloadGen = 1
  #holdNextWorkAndClose = false
  #appendFault: AppendFaultRule | null = null
  #failNextCompletionsEnobufs = false

  constructor(options?: { readonly appendFault?: AppendFaultRule }) {
    this.#appendFault = options?.appendFault ?? null
    this.#resetConnectionState()
  }

  #resetConnectionState(): void {
    this.#closed = false
    this.#lastToken = 0
    this.#inflightTokens.clear()
    this.#handles.clear()
    this.#handles.set(1, { generation: 1, kind: "instance", live: true })
    this.#buffers.clear()
    this.#textures.clear()
    this.#surfaces.clear()
    this.#unusableSurfaceTexKeys.clear()
    this.#shaderLabels.clear()
    this.#deviceScopes.clear()
    this.#suppressDeviceLostKeys.clear()
    this.#replies.length = 0
    this.#heldBatchReplies.length = 0
    this.#holdingBatch = false
    this.#payloads.length = 0
    this.#holdNextWorkAndClose = false
  }

  get pendingReplyCount(): number {
    return this.#replies.length
  }

  get isClosed(): boolean {
    return this.#closed
  }

  imports(): MockGpuImports {
    return {
      setMemory: (mem) => {
        this.#memory = mem
      },
      open: (flags, outPtr) => this.#open(flags, outPtr),
      append: (connId, ptr, len) => this.#append(connId, ptr, len),
      completions: (connId, dstPtr, dstLen, timeoutNs, outWrittenPtr) =>
        this.#completions(connId, dstPtr, dstLen, timeoutNs, outWrittenPtr),
      payload: (connId, handlePtr, dstPtr, dstLen) =>
        this.#payload(connId, handlePtr, dstPtr, dstLen),
      close: (connId) => this.#close(connId),
    }
  }

  #memU8(): Uint8Array {
    assert.ok(this.#memory, "Wasm memory missing")
    return new Uint8Array(this.#memory.buffer)
  }

  #memView(): DataView {
    assert.ok(this.#memory, "Wasm memory missing")
    return new DataView(this.#memory.buffer)
  }

  #open(flags: number, outPtr: number): number {
    assert.equal(flags, 0, "runtime_gpu.open flags must be 0")
    if (this.stats.openCount !== this.stats.closeCount) return WASI_ERRNO.EMFILE
    this.#resetConnectionState()
    this.#connId += 1
    this.stats.openCount += 1
    this.#memView().setUint32(outPtr, this.#connId, true)
    return 0
  }

  #close(connId: number): number {
    assert.equal(connId, this.#connId, "close unknown connId")
    this.#closed = true
    this.stats.closeCount += 1
    return 0
  }

  #admitToken(token: number): void {
    assert.ok(
      token > this.#lastToken,
      `Wire tokens must strictly increase: ${token} <= ${this.#lastToken}`,
    )
    this.#lastToken = token
    this.#inflightTokens.add(token)
    if (this.#inflightTokens.size > this.stats.maxWireInflight) {
      this.stats.maxWireInflight = this.#inflightTokens.size
    }
    assert.ok(
      this.#inflightTokens.size <= MOCK_LIMITS.MAX_WIRE_INFLIGHT,
      `Exceeded 64 in-flight wire tokens: ${this.#inflightTokens.size}`,
    )
  }

  #pushReply(
    name: string,
    token: number,
    status: number,
    values: Readonly<Record<string, number | WireHandle | string | null>>,
  ): void {
    const bytes = encodeCompletionBytes(name, token, status, values)
    if (this.#holdingBatch) {
      this.#heldBatchReplies.push({ token, bytes })
      return
    }
    this.#replies.push({ token, bytes })
  }

  #flushHeldBatch(): void {
    this.#holdingBatch = false
    for (const item of this.#heldBatchReplies) {
      this.#replies.push(item)
    }
    this.#heldBatchReplies.length = 0
  }

  #allocPayload(bytes: Uint8Array): WireHandle {
    const active = this.#payloads.filter((slot) => !slot.consumed).length + 1
    if (active > this.stats.maxConcurrentPayloads) {
      this.stats.maxConcurrentPayloads = active
    }
    const slot: MockPayloadSlot = {
      id: this.#payloads.length + 1,
      generation: this.#nextPayloadGen++,
      bytes: bytes.slice(),
      consumed: false,
    }
    this.#payloads.push(slot)
    return { id: slot.id, generation: slot.generation }
  }

  #reserveHandle(h: WireHandle, kind: string): void {
    assert.ok(h.id > 1, `Cannot reserve root handle (${h.id},${h.generation})`)
    const prior = this.#handles.get(h.id)
    const expectedGen = prior ? prior.generation + 1 : 1
    assert.ok(!prior || !prior.live, `Handle slot ${h.id} already live`)
    assert.equal(
      h.generation,
      expectedGen,
      `Invalid handle generation for slot ${h.id}: got ${h.generation}, expected ${expectedGen}`,
    )
    this.#handles.set(h.id, { generation: h.generation, kind, live: true })
  }

  #releaseHandle(h: WireHandle, kind: string): void {
    assert.ok(
      !(h.id === 1 && h.generation === 1),
      "Root instance handle (1,1) must NEVER be released via 0x1000",
    )
    const slot = this.#handles.get(h.id)
    assert.ok(
      slot && slot.live && slot.generation === h.generation && slot.kind === kind,
      `Invalid 0x1000 release for ${kind}(${h.id},${h.generation})`,
    )
    slot.live = false
    this.stats.releaseCalls += 1
    this.stats.releasedHandles.push({ kind, id: h.id, generation: h.generation })
    this.stats.eventOrder.push(`release:${kind}:${h.id}:${h.generation}`)
    const key = handleKey(h)
    if (this.#unusableSurfaceTexKeys.delete(key)) {
      this.stats.unusableSurfaceTextureReleases += 1
    }
    this.#buffers.delete(key)
    this.#surfaces.delete(key)
    this.#textures.delete(key)
  }

  #shouldFailAppend(raw: Uint8Array): number | null {
    if (!this.#appendFault) return null
    let offset = 0
    while (offset < raw.byteLength) {
      const hdr = readRecordHeader(raw, offset)
      if (hdr.opcode < WIRE_OP.RELEASE) {
        const spec = callByOpcode(hdr.opcode)
        if (spec.name === this.#appendFault.callName) {
          const errno = this.#appendFault.errno
          this.#appendFault = null
          this.#closed = true
          return errno
        }
      }
      offset += hdr.length
    }
    return null
  }

  #append(connId: number, ptr: number, len: number): number {
    if (connId !== this.#connId || this.#closed) return WASI_ERRNO.EPIPE
    assert.ok(len <= MOCK_LIMITS.MAX_LOGICAL_BYTES, `Logical append exceeds 16 MiB: ${len}`)
    this.stats.appendCalls += 1
    const raw = this.#memU8().slice(ptr, ptr + len)
    const injectedErrno = this.#shouldFailAppend(raw)
    if (injectedErrno !== null) return injectedErrno
    let offset = 0
    while (offset < raw.byteLength) {
      const hdr = readRecordHeader(raw, offset)
      const slice = raw.subarray(offset, offset + hdr.length)
      this.#dispatchRecord(hdr.opcode, slice)
      offset += hdr.length
    }
    return 0
  }

  #dispatchRecord(opcode: number, bytes: Uint8Array): void {
    if (opcode === WIRE_OP.RELEASE) {
      const cursor = new WireCursor(bytes, 8)
      const kindNum = cursor.u32()
      const handle = cursor.handle()!
      cursor.finish()
      const kind = OBJECT_KIND_BY_NUM.get(kindNum)
      assert.ok(kind, `Unknown release object_kind ${kindNum}`)
      this.#releaseHandle(handle, kind)
      return
    }
    if (opcode === WIRE_OP.ENCODE || opcode === WIRE_OP.RENDER_BUNDLE) {
      this.#handleEncodeBlob(opcode, bytes)
      return
    }
    if (opcode === WIRE_OP.BUFFER_UNMAP_WRITES) {
      this.#handleUnmapWrites(bytes)
      return
    }
    this.#handleTopCall(callByOpcode(opcode), bytes)
  }

  #handleEncodeBlob(opcode: number, bytes: Uint8Array): void {
    const cursor = new WireCursor(bytes, 8)
    const encHandle = cursor.handle()!
    const cmdBytes = cursor.bytes()
    cursor.finish()
    this.stats.encodeCalls += 1
    this.stats.eventOrder.push(`encode:${encHandle.id}:${encHandle.generation}`)

    let pos = 0
    let activePassKind: string | null = null
    let finished = false
    const isCommandEncoder = opcode === WIRE_OP.ENCODE
    while (pos < cmdBytes.byteLength) {
      const hdr = readRecordHeader(cmdBytes, pos)
      const spec = callByOpcode(hdr.opcode)
      assert.ok(!finished, `Nested command ${spec.name} after encoder finish`)
      if (isCommandEncoder) {
        const expectedContext: string = activePassKind ? "pass" : "encoder"
        const expectedReceiver: string = activePassKind ?? "command_encoder"
        assert.equal(
          spec.context,
          expectedContext,
          `Invalid encoder/pass nesting: ${spec.name} in ${expectedContext}`,
        )
        assert.equal(spec.receiver, expectedReceiver, `Wrong pass receiver for ${spec.name}`)
      }
      if (spec.result.kind === "handle") {
        const inner = new WireCursor(cmdBytes.subarray(pos, pos + hdr.length), 8)
        const res = inner.handle()!
        this.#reserveHandle(res, spec.result.object)
        this.stats.eventOrder.push(`nested:${spec.name}:${res.id}:${res.generation}`)
      }
      if (spec.name === "command_encoder.begin_render_pass") activePassKind = "render_pass_encoder"
      else if (spec.name === "command_encoder.begin_compute_pass")
        activePassKind = "compute_pass_encoder"
      else if (spec.name === "render_pass_encoder.end" || spec.name === "compute_pass_encoder.end")
        activePassKind = null
      else if (
        spec.name === "command_encoder.finish" ||
        spec.name === "render_bundle_encoder.finish"
      )
        finished = true
      pos += hdr.length
    }
    assert.equal(activePassKind, null, "Unclosed pass in 0x1001 encode blob")
  }

  #handleUnmapWrites(bytes: Uint8Array): void {
    const cursor = new WireCursor(bytes, 8)
    const h = cursor.handle()!
    const count = cursor.u32()
    const buf = this.#buffers.get(handleKey(h))
    assert.ok(buf, "Unknown buffer for 0x1003 unmap writes")
    assert.ok(
      buf.mappedForWrite,
      `Protocol error: 0x1003 unmap writes sent for non-mapped/destroyed-device buffer (${h.id},${h.generation})`,
    )
    for (let i = 0; i < count; i += 1) {
      const off = Number(cursor.u64())
      const data = cursor.bytes()
      buf.data.set(data, off)
      cursor.align(4)
    }
    buf.mappedForWrite = false
    this.stats.unmapWritesCalls += 1
    const prev = this.stats.unmapWritesByDevice.get(buf.deviceKey) ?? 0
    this.stats.unmapWritesByDevice.set(buf.deviceKey, prev + 1)
  }

  #handleTopCall(spec: StreamCallSpec, bytes: Uint8Array): void {
    const cursor = new WireCursor(bytes, 8)
    const result = spec.result.kind === "handle" ? cursor.handle()! : null
    if (result && spec.result.kind === "handle") {
      this.#reserveHandle(result, spec.result.object)
    }
    const token = spec.token ? cursor.token() : 0
    if (token !== 0) {
      this.#admitToken(token)
    }
    const receiver = cursor.handle()!

    if (this.#handleAsyncOrLifecycleCall(spec, result, token, receiver, cursor)) return
    if (this.#handleSurfaceCall(spec, result, token, receiver, cursor)) return
    if (this.#handleQueryCall(spec, token, cursor)) return
    this.#handleResourceCall(spec, result, token, receiver, cursor)
  }

  #recordScopeValidationError(deviceKey: string, message: string): void {
    const stack = this.#deviceScopes.get(deviceKey)
    if (!stack || stack.length === 0) return
    const top = stack[stack.length - 1]!
    if (top.errorType === "no_error") {
      top.errorType = "validation"
      top.message = message
    }
  }

  #handleAsyncOrLifecycleCall(
    spec: StreamCallSpec,
    result: WireHandle | null,
    token: number,
    receiver: WireHandle,
    cursor: WireCursor,
  ): boolean {
    const name = spec.name
    if (name === "instance.request_adapter") {
      this.#pushReply("adapter", token, 0, {
        status: gpuEnum("enum.request_adapter_status", "success"),
        adapter: result!,
        message: "",
      })
      return true
    }
    if (name === "adapter.request_device") {
      this.stats.requestDeviceCalls += 1
      const hasDesc = cursor.u32() === 1
      let label = ""
      if (hasDesc) {
        assert.equal(cursor.u32(), 0) /* nextInChain */
        label = cursor.string(false) ?? ""
      }
      if (label === "FAIL_DEVICE_CREATION") {
        this.#pushReply("device", token, WASI_ERRNO.EINVAL, {
          status: gpuEnum("enum.request_device_status", "error"),
          device: result!,
          message: "mock device creation failed",
        })
        return true
      }
      this.#deviceScopes.set(handleKey(result!), [])
      this.#pushReply("device", token, 0, {
        status: gpuEnum("enum.request_device_status", "success"),
        device: result!,
        message: "",
      })
      return true
    }
    if (name === "device.push_error_scope") {
      const key = handleKey(receiver)
      const stack = this.#deviceScopes.get(key) ?? []
      stack.push({ errorType: "no_error", message: "" })
      this.#deviceScopes.set(key, stack)
      return true
    }
    if (name === "device.pop_error_scope") {
      const stack = this.#deviceScopes.get(handleKey(receiver))
      const entry = stack?.pop()
      const errType = entry ? entry.errorType : "validation"
      const message = entry ? entry.message : "mock validation error"
      this.#pushReply("error-scope", token, 0, {
        status: gpuEnum("enum.pop_error_scope_status", "success"),
        type: gpuEnum("enum.error_type", errType),
        message,
      })
      return true
    }
    if (name === "queue.on_submitted_work_done") {
      if (this.#holdNextWorkAndClose) {
        this.#holdNextWorkAndClose = false
        this.#pushReply("closed", 0, 0, { reason: 1 })
        this.#closed = true
        return true
      }
      this.#pushReply("queue-work-result", token, 0, {
        status: gpuEnum("enum.queue_work_done_status", "success"),
        message: "",
      })
      return true
    }
    if (name === "device.destroy") {
      const devKey = handleKey(receiver)
      for (const buf of this.#buffers.values()) {
        if (buf.deviceKey === devKey) {
          buf.mappedForWrite = false
        }
      }
      if (!this.#suppressDeviceLostKeys.has(devKey)) {
        this.#pushReply("device-lost", 0, 0, {
          device: receiver,
          reason: gpuEnum("enum.device_lost_reason", "destroyed"),
          message: "device destroyed",
        })
        this.#pushReply("uncaptured-error", 0, 0, {
          device: receiver,
          type: gpuEnum("enum.error_type", "validation"),
          message: "post-loss must be suppressed",
        })
      }
      return true
    }
    if (name === "device.set_label") {
      const label = cursor.string(false) ?? ""
      if (label === "EMIT_UNCAPTURED_ERROR") {
        this.#pushReply("uncaptured-error", 0, 0, {
          device: receiver,
          type: gpuEnum("enum.error_type", "validation"),
          message: "mock uncaptured error",
        })
      } else if (label === "HOLD_NEXT_WORK_AND_CLOSE") {
        this.#holdNextWorkAndClose = true
      } else if (label === "RECORD_SCOPE_VALIDATION_ERROR") {
        this.#recordScopeValidationError(handleKey(receiver), "mock validation error")
      } else if (label === "HOLD_BATCH_START") {
        this.#holdingBatch = true
      } else if (label === "HOLD_BATCH_END") {
        assert.equal(this.#heldBatchReplies.length, 1, "expected a held sync barrier")
        this.#holdingBatch = false
      } else if (label === "HOLD_BATCH_FLUSH") {
        this.#flushHeldBatch()
      } else if (label === "INJECT_ENOBUFS_ONCE") {
        this.#failNextCompletionsEnobufs = true
      } else if (label === "SUPPRESS_DEVICE_LOST_ON_DESTROY") {
        this.#suppressDeviceLostKeys.add(handleKey(receiver))
      }
      return true
    }
    return false
  }

  #handleSurfaceCall(
    spec: StreamCallSpec,
    result: WireHandle | null,
    token: number,
    receiver: WireHandle,
    cursor: WireCursor,
  ): boolean {
    if (spec.name === "instance.create_surface") {
      const chainCount = cursor.u32()
      assert.equal(chainCount, 1, "Expected waffle surface chain")
      const sType = cursor.u32()
      assert.equal(sType, 4096, "Expected surface_source_waffle sType 4096")
      const surfaceId = cursor.u32()
      this.#surfaces.set(handleKey(result!), {
        handle: result!,
        surfaceId,
        hasCredit: true,
        presentCount: 0,
        refusals: 0,
      })
      return true
    }
    if (spec.name === "surface.configure") {
      const surf = this.#surfaces.get(handleKey(receiver))
      assert.ok(surf, "Unknown surface in configure")
      surf.hasCredit = true
      return true
    }
    if (spec.name === "surface.set_label") {
      const surf = this.#surfaces.get(handleKey(receiver))
      const label = cursor.string(false) ?? ""
      if (surf && label === "GRANT_FRAME_CREDIT") {
        surf.hasCredit = true
        this.#pushReply("frame-credit", 0, 0, { surface: surf.handle })
      }
      return true
    }
    if (spec.name === "surface.get_current_texture") {
      const surf = this.#surfaces.get(handleKey(receiver))
      assert.ok(surf, "Unknown surface in acquire")
      const prevCount = this.stats.surfaceAcquiresBySurfaceId.get(surf.surfaceId) ?? 0
      this.stats.surfaceAcquiresBySurfaceId.set(surf.surfaceId, prevCount + 1)
      if (!surf.hasCredit) {
        this.#unusableSurfaceTexKeys.add(handleKey(result!))
        this.#pushReply("surface-texture", token, 0, {
          texture: result!,
          status: gpuEnum("enum.surface_get_current_texture_status", "timeout"),
        })
        if (surf.refusals > 0) {
          surf.refusals -= 1
          surf.hasCredit = surf.refusals === 0
          this.#pushReply("frame-credit", 0, 0, { surface: surf.handle })
        }
        return true
      }
      this.#pushReply("surface-texture", token, 0, {
        texture: result!,
        status: gpuEnum("enum.surface_get_current_texture_status", "success_optimal"),
      })
      return true
    }
    if (spec.name === "surface.present") {
      const surf = this.#surfaces.get(handleKey(receiver))
      assert.ok(surf, "Unknown surface in present")
      surf.presentCount += 1
      this.stats.surfacePresentsBySurfaceId.set(surf.surfaceId, surf.presentCount)
      surf.refusals = SURFACE_REFUSALS_PER_FRAME.get(surf.surfaceId) ?? 0
      if (surf.surfaceId === 101 || surf.refusals > 0) {
        surf.hasCredit = false
      }
      const ticket = surf.surfaceId >= 200 ? surf.presentCount : 0
      this.#pushReply("present", token, 0, {
        status: gpuEnum("enum.status", "success"),
        ticket,
      })
      if (surf.surfaceId === SURFACE_SHOWN_AT_ONCE)
        this.#pushReply("frame-credit", 0, 0, { surface: surf.handle })
      return true
    }
    return false
  }

  #handleQueryCall(spec: StreamCallSpec, token: number, cursor: WireCursor): boolean {
    if (spec.lowering.kind !== "query") return false
    const cOutput = streamMetadata.cOutput[spec.name]
    assert.ok(cOutput, `Missing cOutput for query ${spec.name}`)
    let bytes: Uint8Array
    if (spec.lowering.adapter === "surface-capabilities") {
      const adapter = cursor.handle()
      assert.ok(adapter, "Surface capabilities need an adapter")
      const slot = this.#handles.get(adapter.id)
      assert.ok(slot?.live && slot.kind === "adapter", "Capability adapter is not a live adapter")
      bytes = encodeMockSurfaceCapabilitiesPayload()
    } else if (spec.lowering.adapter === "limits") {
      bytes = encodeMockLimitsPayload()
    } else if (spec.lowering.adapter === "info") {
      bytes = encodeMockAdapterInfoPayload()
    } else if (
      spec.lowering.adapter === "has-feature" ||
      spec.lowering.adapter === "has-wgsl-feature"
    ) {
      bytes = encodeMockHasFeaturePayload(true)
    } else {
      bytes = encodeMockFeatureListPayload([])
    }
    const payload = this.#allocPayload(bytes)
    this.#pushReply("query-result", token, 0, {
      opcode: spec.opcode,
      payload,
      length: bytes.byteLength,
    })
    return true
  }

  #hasDuplicateConstants(cursor: WireCursor): boolean {
    const count = cursor.u32()
    cursor.align(4)
    const seen = new Set<string>()
    for (let i = 0; i < count; i += 1) {
      cursor.align(4)
      assert.equal(cursor.u32(), 0) /* constant.nextInChain */
      const key = cursor.string(false) ?? ""
      cursor.u64() /* f64 value */
      if (seen.has(key)) return true
      seen.add(key)
    }
    return false
  }

  #handleResourceCall(
    spec: StreamCallSpec,
    result: WireHandle | null,
    token: number,
    receiver: WireHandle,
    cursor: WireCursor,
  ): void {
    const name = spec.name
    if (name === "device.create_buffer") {
      assert.equal(cursor.u32(), 0) /* nextInChain */
      const label = cursor.string(false) ?? ""
      cursor.u64() /* usage */
      const size = Number(cursor.u64())
      const mappedAtCreation = cursor.bool()
      const allocBytes = size <= MOCK_LIMITS.MAX_LOGICAL_BYTES ? size : 0
      this.#buffers.set(handleKey(result!), {
        handle: result!,
        deviceKey: handleKey(receiver),
        size,
        data: new Uint8Array(allocBytes),
        label,
        mappedForWrite: mappedAtCreation,
        pendingCancelToken: null,
      })
      return
    }
    if (name === "device.create_texture") {
      this.#handleCreateTexture(result!, cursor)
      return
    }
    if (name === "device.create_compute_pipeline") {
      assert.equal(cursor.u32(), 0) /* nextInChain */
      const label = cursor.string(false) ?? ""
      if (label.length > 0) this.stats.eventOrder.push(`compute_pipeline:${label}`)
      cursor.handle(true) /* layout */
      assert.equal(cursor.u32(), 0) /* compute.nextInChain */
      cursor.handle(false) /* compute.module */
      const entryPoint = cursor.string(true) ?? ""
      if (this.#hasDuplicateConstants(cursor)) {
        this.#pushReply("call-exception", 0, WASI_ERRNO.EINVAL, {
          opcode: spec.opcode,
          message: "Invalid or duplicate constant key",
        })
        return
      }
      if (entryPoint === "INVALID_ENTRY_POINT") {
        this.#recordScopeValidationError(
          handleKey(receiver),
          `Invalid compute entry point: ${entryPoint}`,
        )
      }
      return
    }
    if (name === "device.create_render_pipeline") {
      assert.equal(cursor.u32(), 0) /* nextInChain */
      cursor.string(false) /* label */
      cursor.handle(true) /* layout */
      assert.equal(cursor.u32(), 0) /* vertex.nextInChain */
      cursor.handle(false) /* vertex.module */
      const entryPoint = cursor.string(true) ?? ""
      if (this.#hasDuplicateConstants(cursor)) {
        this.#pushReply("call-exception", 0, WASI_ERRNO.EINVAL, {
          opcode: spec.opcode,
          message: "Invalid or duplicate constant key",
        })
        return
      }
      if (entryPoint === "INVALID_ENTRY_POINT") {
        this.#recordScopeValidationError(
          handleKey(receiver),
          `Invalid vertex entry point: ${entryPoint}`,
        )
      }
      return
    }
    if (name === "buffer.set_label") {
      const buf = this.#buffers.get(handleKey(receiver))
      if (buf) buf.label = cursor.string(false) ?? ""
      return
    }
    if (name === "queue.write_buffer") {
      const bufHandle = cursor.handle()!
      const buf = this.#buffers.get(handleKey(bufHandle))
      assert.ok(buf, "Unknown buffer in writeBuffer")
      const offset = Number(cursor.u64())
      const data = cursor.bytes()
      this.stats.writeBufferCalls += 1
      if (data.byteLength > this.stats.maxWriteBufferChunk) {
        this.stats.maxWriteBufferChunk = data.byteLength
      }
      buf.data.set(data, offset)
      return
    }
    if (name === "queue.write_texture") {
      this.#handleWriteTexture(cursor)
      return
    }
    if (name === "buffer.map_async") {
      this.#handleMapAsync(token, receiver, cursor)
      return
    }
    if (name === "buffer.unmap") {
      const buf = this.#buffers.get(handleKey(receiver))
      if (buf) {
        buf.mappedForWrite = false
        if (buf.pendingCancelToken !== null) {
          const tok = buf.pendingCancelToken
          buf.pendingCancelToken = null
          this.#pushReply("map-result", tok, 0, {
            status: gpuEnum("enum.map_async_status", "aborted"),
            message: "canceled before complete",
            payload: null,
            length: 0,
          })
        }
      }
      return
    }
    if (name === "device.create_shader_module") {
      const chainCount = cursor.u32()
      let wgsl = ""
      if (chainCount === 1) {
        const sType = cursor.u32()
        assert.equal(sType, 2, "Expected ShaderSourceWGSL sType 2")
        wgsl = cursor.string(false) ?? ""
      }
      this.#shaderLabels.set(handleKey(result!), wgsl)
      return
    }
    if (name === "shader_module.get_compilation_info") {
      this.#handleCompilationInfo(token, receiver)
    }
  }

  #handleCreateTexture(result: WireHandle, cursor: WireCursor): void {
    assert.equal(cursor.u32(), 0) /* nextInChain */
    cursor.string(false) /* label */
    cursor.u64() /* usage */
    cursor.u32() /* dimension */
    const width = cursor.u32()
    const height = cursor.u32()
    const depth = cursor.u32()
    const format = cursor.u32()
    const dims = textureBlockDims(format)
    const blocksX = Math.ceil(width / dims.bw)
    const blocksY = Math.ceil(height / dims.bh)
    const totalBytes = blocksX * blocksY * depth * dims.bpb
    const record: MockTextureRecord = {
      handle: result,
      width,
      height,
      depth,
      format,
      blockWidth: dims.bw,
      blockHeight: dims.bh,
      bytesPerBlock: dims.bpb,
      data: new Uint8Array(totalBytes),
      tiles: [],
    }
    this.#textures.set(handleKey(result), record)
    this.stats.textures.push(record)
  }

  #handleWriteTexture(cursor: WireCursor): void {
    const texHandle = cursor.handle()!
    cursor.u32() /* mipLevel */
    const originX = cursor.u32()
    const originY = cursor.u32()
    const originZ = cursor.u32()
    cursor.u32() /* aspect */
    const data = cursor.bytes()
    cursor.align(4)
    const layoutOffset = Number(cursor.u64())
    const bytesPerRow = cursor.u32()
    const rowsPerImage = cursor.u32()
    const width = cursor.u32()
    const height = cursor.u32()
    const depth = cursor.u32()

    this.stats.writeTextureCalls += 1
    if (data.byteLength > this.stats.maxWriteTextureChunk) {
      this.stats.maxWriteTextureChunk = data.byteLength
    }

    const tex = this.#textures.get(handleKey(texHandle))
    if (!tex) return
    tex.tiles.push({
      originX,
      originY,
      originZ,
      width,
      height,
      depth,
      bytesPerRow,
      rowsPerImage,
      byteLength: data.byteLength,
    })

    const dstBlocksX = Math.ceil(tex.width / tex.blockWidth)
    const dstBlocksY = Math.ceil(tex.height / tex.blockHeight)
    const dstRowBytes = dstBlocksX * tex.bytesPerBlock
    const dstLayerBytes = dstRowBytes * dstBlocksY
    const copyBlocksX = Math.ceil(width / tex.blockWidth)
    const copyBlocksY = Math.ceil(height / tex.blockHeight)
    const copyRowBytes = copyBlocksX * tex.bytesPerBlock
    const srcBpr = bytesPerRow === 0 || bytesPerRow === 0xffffffff ? copyRowBytes : bytesPerRow
    const srcRpi = rowsPerImage === 0 || rowsPerImage === 0xffffffff ? copyBlocksY : rowsPerImage

    for (let z = 0; z < depth; z += 1) {
      for (let by = 0; by < copyBlocksY; by += 1) {
        const srcOff = layoutOffset + (z * srcRpi + by) * srcBpr
        if (srcOff >= data.byteLength) continue
        const avail = Math.min(copyRowBytes, data.byteLength - srcOff)
        const dstBlockY = originY / tex.blockHeight + by
        const dstBlockX = originX / tex.blockWidth
        const dstOff =
          (originZ + z) * dstLayerBytes + dstBlockY * dstRowBytes + dstBlockX * tex.bytesPerBlock
        if (dstOff + avail <= tex.data.byteLength) {
          tex.data.set(data.subarray(srcOff, srcOff + avail), dstOff)
        }
      }
    }
  }

  #handleMapAsync(token: number, receiver: WireHandle, cursor: WireCursor): void {
    const buf = this.#buffers.get(handleKey(receiver))
    assert.ok(buf, "Unknown buffer in map_async")
    const mode = Number(cursor.u64())
    const offset = Number(cursor.u64())
    const rawSize = cursor.u64()
    const size = rawSize === MOCK_LIMITS.WHOLE_MAP_SIZE ? buf.size - offset : Number(rawSize)
    this.stats.mapAsyncCalls += 1
    if (buf.label.length > 0) this.stats.eventOrder.push(`map_async:${buf.label}`)
    if (buf.label === "CANCEL_BEFORE_COMPLETE") {
      buf.pendingCancelToken = token
      return
    }
    if (mode === 2) {
      buf.mappedForWrite = true
    }
    const slice = buf.data.subarray(offset, offset + size)
    const payload = this.#allocPayload(slice)
    this.#pushReply("map-result", token, 0, {
      status: gpuEnum("enum.map_async_status", "success"),
      message: "",
      payload,
      length: slice.byteLength,
    })
  }

  #handleCompilationInfo(token: number, receiver: WireHandle): void {
    const code = this.#shaderLabels.get(handleKey(receiver)) ?? ""
    const count = code.includes("LARGE_DIAGNOSTICS") ? 24 : 1
    const bytes = encodeMockCompilationInfoPayload(count)
    const payload = this.#allocPayload(bytes)
    this.#pushReply("compilation-result", token, 0, {
      status: gpuEnum("enum.compilation_info_request_status", "success"),
      message: "",
      payload,
      length: bytes.byteLength,
    })
  }

  #completions(
    connId: number,
    dstPtr: number,
    dstLen: number,
    _timeoutNs: bigint,
    outWrittenPtr: number,
  ): number {
    if (connId !== this.#connId) return WASI_ERRNO.EBADF
    if (this.#failNextCompletionsEnobufs) {
      this.#failNextCompletionsEnobufs = false
      return WASI_ERRNO.ENOBUFS
    }
    if (this.#replies.length === 0) {
      this.#memView().setUint32(outWrittenPtr, 0, true)
      return this.#closed ? WASI_ERRNO.EPIPE : 0
    }
    const mem = this.#memU8()
    let written = 0
    while (this.#replies.length > 0) {
      const next = this.#replies[0]!
      if (written + next.bytes.byteLength > dstLen) {
        if (written === 0) return WASI_ERRNO.ENOBUFS
        break
      }
      mem.set(next.bytes, dstPtr + written)
      written += next.bytes.byteLength
      if (next.token !== 0) {
        this.#inflightTokens.delete(next.token)
      }
      this.#replies.shift()
    }
    this.#memView().setUint32(outWrittenPtr, written, true)
    return 0
  }

  #payload(connId: number, handlePtr: number, dstPtr: number, dstLen: number): number {
    if (connId !== this.#connId || this.#closed) return WASI_ERRNO.EPIPE
    const dv = this.#memView()
    const id = dv.getUint32(handlePtr, true)
    const generation = dv.getUint32(handlePtr + 4, true)
    this.stats.payloadCalls += 1
    if (id === 0 || generation === 0) {
      this.stats.zeroPayloadHandleCalls += 1
      return WASI_ERRNO.EBADF
    }
    const slot = this.#payloads[id - 1]
    if (!slot || slot.consumed || slot.generation !== generation) {
      return WASI_ERRNO.EBADF
    }
    if (dstLen < slot.bytes.byteLength) {
      return WASI_ERRNO.ENOBUFS
    }
    this.#memU8().set(slot.bytes, dstPtr)
    slot.consumed = true
    return 0
  }
}
