import assert from "node:assert/strict"
import {
  completionBytes,
  decodeCall,
  outputStruct,
  recordHeader,
  wireArray,
  wireBytes,
  wireHandle,
  wireNumber,
  wireObject,
  WireReader,
  type DecodedCall,
  type WireObject,
} from "../../../node_modules/@waffle-os/runtime/browser/gpu/codec.ts"
import {
  gpuObjectKinds,
  gpuStream,
} from "../../../node_modules/@waffle-os/runtime/browser/gpu/generated/tables.ts"
import type { MockGpuImports } from "./mock-wasi-runner.ts"

const WIRE_OP = {
  RELEASE: 0x1000,
  ENCODE: 0x1001,
  RENDER_BUNDLE: 0x1002,
  BUFFER_UNMAP_WRITES: 0x1003,
} as const

const MOCK_LIMITS = {
  MAX_LOGICAL_BYTES: 16 * 1024 * 1024,
  MAX_WIRE_INFLIGHT: 64,
  COMPLETION_CAP: 65536,
  ERRNO_EBADF: -8,
  ERRNO_EPIPE: -32,
  ERRNO_ENOBUFS: -55,
} as const

const OBJ_KIND_BY_NUM = new Map<number, string>(
  Object.entries(gpuObjectKinds).map(([kind, num]) => [num, kind]),
)

interface WireHandle {
  readonly id: number
  readonly generation: number
}

interface HandleRecord {
  generation: number
  kind: string
  live: boolean
}

interface MockBuffer {
  readonly handle: WireHandle
  readonly size: number
  readonly data: Uint8Array
  label: string
  pendingCancelToken: number | null
}

interface MockSurface {
  readonly handle: WireHandle
  readonly surfaceId: number
  hasCredit: boolean
  presentCount: number
}

interface MockPayloadSlot {
  readonly id: number
  readonly generation: number
  readonly bytes: Uint8Array
  consumed: boolean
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
  unmapWritesCalls: number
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
}

function handleKey(h: WireHandle): string {
  return `${h.id}:${h.generation}`
}

const ENUMS_TABLE: Readonly<Record<string, Readonly<Record<string, number>>>> = gpuStream.enums

function wireString(value: unknown): string {
  return typeof value === "string" ? value : ""
}

function enumVal(enumName: string, entryName: string): number {
  const table = ENUMS_TABLE[enumName]
  assert.ok(table, `Missing enum ${enumName}`)
  const value = table[entryName]
  assert.ok(value !== undefined, `Missing enum ${enumName}.${entryName}`)
  return value
}

function defaultMockLimits(): WireObject {
  const out: WireObject = { next_in_chain: [] }
  const layout = gpuStream.structs.limits
  assert.ok(layout, "Missing limits layout")
  for (const field of layout.fields) {
    if (field.name === "next_in_chain") continue
    if (field.type === "uint64") {
      out[field.name] = BigInt(1024 * 1024 * 1024)
    } else if (field.name === "max_texture_dimension_2D") {
      out[field.name] = 8192
    } else {
      out[field.name] = 256
    }
  }
  return out
}

function mockAdapterInfo(): WireObject {
  return {
    next_in_chain: [],
    vendor: "waffle-mock",
    architecture: "mock-gpu",
    device: "mock-adapter",
    description: "Deterministic Mock WebGPU Service",
    backend_type: enumVal("enum.backend_type", "WebGPU"),
    adapter_type: enumVal("enum.adapter_type", "unknown"),
    vendor_ID: 0,
    device_ID: 0,
    subgroup_min_size: 4,
    subgroup_max_size: 32,
  }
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
    unmapWritesCalls: 0,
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
  }

  #memory: WebAssembly.Memory | null = null
  #connId = 0
  #closed = false
  #lastToken = 0
  #inflightTokens = new Set<number>()
  #handles = new Map<number, HandleRecord>()
  #buffers = new Map<string, MockBuffer>()
  #surfaces = new Map<string, MockSurface>()
  #unusableSurfaceTexKeys = new Set<string>()
  #shaderLabels = new Map<string, string>()
  #replies: Array<{ readonly token: number; readonly bytes: Uint8Array }> = []
  #payloads: MockPayloadSlot[] = []
  #nextPayloadGen = 1
  #holdNextWorkAndClose = false

  constructor() {
    this.#resetConnectionState()
  }

  #resetConnectionState(): void {
    this.#closed = false
    this.#lastToken = 0
    this.#inflightTokens.clear()
    this.#handles.clear()
    this.#handles.set(1, { generation: 1, kind: "instance", live: true })
    this.#buffers.clear()
    this.#surfaces.clear()
    this.#unusableSurfaceTexKeys.clear()
    this.#shaderLabels.clear()
    this.#replies.length = 0
    this.#payloads.length = 0
    this.#holdNextWorkAndClose = false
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

  #pushReply(name: string, token: number, status: number, value: WireObject): void {
    const bytes = completionBytes(name, token, status, value, MOCK_LIMITS.COMPLETION_CAP)
    this.#replies.push({ token, bytes })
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
  }

  #append(connId: number, ptr: number, len: number): number {
    if (connId !== this.#connId || this.#closed) return MOCK_LIMITS.ERRNO_EPIPE
    assert.ok(len <= MOCK_LIMITS.MAX_LOGICAL_BYTES, `Logical append exceeds 16 MiB: ${len}`)
    this.stats.appendCalls += 1
    const raw = this.#memU8().slice(ptr, ptr + len)
    let offset = 0
    while (offset < raw.byteLength) {
      const hdr = recordHeader(raw, offset)
      const slice = raw.subarray(offset, offset + hdr.length)
      this.#dispatchRecord(hdr.opcode, slice)
      offset += hdr.length
    }
    return 0
  }

  #dispatchRecord(opcode: number, bytes: Uint8Array): void {
    if (opcode === WIRE_OP.RELEASE) {
      const layout = gpuStream.records.find((entry) => entry.opcode === WIRE_OP.RELEASE)!
      const reader = new WireReader(bytes, 8)
      const fields = reader.fields(layout.fields)
      reader.finish()
      const kind = OBJ_KIND_BY_NUM.get(wireNumber(fields.object_kind))
      assert.ok(kind, "Unknown release object_kind")
      this.#releaseHandle(wireHandle(fields.object), kind)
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
    const call = decodeCall(bytes)
    this.#handleTopCall(call)
  }

  #handleEncodeBlob(opcode: number, bytes: Uint8Array): void {
    const layout = gpuStream.records.find((entry) => entry.opcode === opcode)!
    const reader = new WireReader(bytes, 8)
    const fields = reader.fields(layout.fields)
    reader.finish()
    const encHandle = wireHandle(fields.encoder)
    const cmdBytes = fields.commands
    assert.ok(cmdBytes instanceof Uint8Array, "Missing encode command bytes")
    this.stats.encodeCalls += 1
    this.stats.eventOrder.push(`encode:${encHandle.id}:${encHandle.generation}`)

    let pos = 0
    while (pos < cmdBytes.byteLength) {
      const hdr = recordHeader(cmdBytes, pos)
      const call = decodeCall(cmdBytes.subarray(pos, pos + hdr.length))
      if (call.layout.result.kind === "handle") {
        const res = wireHandle(call.fields.result)
        this.#reserveHandle(res, call.layout.result.object)
        this.stats.eventOrder.push(`nested:${call.layout.name}:${res.id}:${res.generation}`)
      }
      pos += hdr.length
    }
  }

  #handleUnmapWrites(bytes: Uint8Array): void {
    const layout = gpuStream.records.find((entry) => entry.opcode === WIRE_OP.BUFFER_UNMAP_WRITES)!
    const reader = new WireReader(bytes, 8)
    const fields = reader.fields(layout.fields)
    reader.finish()
    const h = wireHandle(fields.buffer)
    const buf = this.#buffers.get(handleKey(h))
    assert.ok(buf, "Unknown buffer for 0x1003 unmap writes")
    for (const entry of wireArray(fields.ranges)) {
      const obj = wireObject(entry)
      const off = Number(obj.offset as bigint)
      const data = wireBytes(obj.data)
      buf.data.set(data, off)
    }
    this.stats.unmapWritesCalls += 1
  }

  #handleTopCall(call: DecodedCall): void {
    const { layout, fields } = call
    const result = layout.result.kind === "handle" ? wireHandle(fields.result) : null
    if (result && layout.result.kind === "handle") {
      this.#reserveHandle(result, layout.result.object)
    }
    if (layout.token) {
      this.#admitToken(wireNumber(fields.token))
    }
    if (this.#handleAsyncOrLifecycleCall(call, result)) return
    if (this.#handleSurfaceCall(call, result)) return
    if (this.#handleQueryCall(call)) return
    this.#handleResourceCall(call, result)
  }

  #handleAsyncOrLifecycleCall(call: DecodedCall, result: WireHandle | null): boolean {
    const { layout, fields } = call
    const name = layout.name
    if (name === "instance.request_adapter") {
      this.#pushReply("adapter", wireNumber(fields.token), 0, {
        status: enumVal("enum.request_adapter_status", "success"),
        adapter: { ...result! },
        message: "",
      })
      return true
    }
    if (name === "adapter.request_device") {
      this.#pushReply("device", wireNumber(fields.token), 0, {
        status: enumVal("enum.request_device_status", "success"),
        device: { ...result! },
        message: "",
      })
      return true
    }
    if (name === "device.pop_error_scope") {
      this.#pushReply("error-scope", wireNumber(fields.token), 0, {
        status: enumVal("enum.pop_error_scope_status", "success"),
        type: enumVal("enum.error_type", "validation"),
        message: "mock validation error",
      })
      return true
    }
    if (name === "queue.on_submitted_work_done") {
      const token = wireNumber(fields.token)
      if (this.#holdNextWorkAndClose) {
        this.#holdNextWorkAndClose = false
        this.#pushReply("closed", 0, 0, { reason: 1 })
        this.#closed = true
        return true
      }
      this.#pushReply("queue-work-result", token, 0, {
        status: enumVal("enum.queue_work_done_status", "success"),
        message: "",
      })
      return true
    }
    if (name === "device.destroy") {
      const devHandle = wireHandle(fields.receiver)
      this.#pushReply("device-lost", 0, 0, {
        device: { ...devHandle },
        reason: enumVal("enum.device_lost_reason", "destroyed"),
        message: "device destroyed",
      })
      this.#pushReply("uncaptured-error", 0, 0, {
        device: { ...devHandle },
        type: enumVal("enum.error_type", "validation"),
        message: "post-loss must be suppressed",
      })
      return true
    }
    if (name === "device.set_label") {
      const devHandle = wireHandle(fields.receiver)
      const label = wireString(fields.label)
      if (label === "EMIT_UNCAPTURED_ERROR") {
        this.#pushReply("uncaptured-error", 0, 0, {
          device: { ...devHandle },
          type: enumVal("enum.error_type", "validation"),
          message: "mock uncaptured error",
        })
      } else if (label === "HOLD_NEXT_WORK_AND_CLOSE") {
        this.#holdNextWorkAndClose = true
      }
      return true
    }
    return false
  }

  #handleSurfaceCall(call: DecodedCall, result: WireHandle | null): boolean {
    const { layout, fields } = call
    if (layout.name === "instance.create_surface") {
      const desc = wireObject(fields.descriptor)
      const chain = wireArray(desc.next_in_chain)
      const first = wireObject(wireObject(chain[0]).value)
      const surfaceId = wireNumber(first.surface_id)
      this.#surfaces.set(handleKey(result!), {
        handle: result!,
        surfaceId,
        hasCredit: true,
        presentCount: 0,
      })
      return true
    }
    if (layout.name === "surface.configure") {
      const surf = this.#surfaces.get(handleKey(wireHandle(fields.receiver)))
      assert.ok(surf, "Unknown surface in configure")
      surf.hasCredit = true
      return true
    }
    if (layout.name === "surface.set_label") {
      const surf = this.#surfaces.get(handleKey(wireHandle(fields.receiver)))
      if (surf && fields.label === "GRANT_FRAME_CREDIT") {
        surf.hasCredit = true
        this.#pushReply("frame-credit", 0, 0, { surface: { ...surf.handle } })
      }
      return true
    }
    if (layout.name === "surface.get_current_texture") {
      const surf = this.#surfaces.get(handleKey(wireHandle(fields.receiver)))
      assert.ok(surf, "Unknown surface in acquire")
      const prevCount = this.stats.surfaceAcquiresBySurfaceId.get(surf.surfaceId) ?? 0
      this.stats.surfaceAcquiresBySurfaceId.set(surf.surfaceId, prevCount + 1)
      if (!surf.hasCredit) {
        this.#unusableSurfaceTexKeys.add(handleKey(result!))
        this.#pushReply("surface-texture", wireNumber(fields.token), 0, {
          texture: { ...result! },
          status: enumVal("enum.surface_get_current_texture_status", "timeout"),
        })
        return true
      }
      this.#pushReply("surface-texture", wireNumber(fields.token), 0, {
        texture: { ...result! },
        status: enumVal("enum.surface_get_current_texture_status", "success_optimal"),
      })
      return true
    }
    if (layout.name === "surface.present") {
      const surf = this.#surfaces.get(handleKey(wireHandle(fields.receiver)))
      assert.ok(surf, "Unknown surface in present")
      surf.presentCount += 1
      this.stats.surfacePresentsBySurfaceId.set(surf.surfaceId, surf.presentCount)
      if (surf.surfaceId === 101) {
        surf.hasCredit = false
      }
      this.#pushReply("present", wireNumber(fields.token), 0, {
        status: enumVal("enum.status", "success"),
        ticket: 0,
      })
      return true
    }
    return false
  }

  #handleQueryCall(call: DecodedCall): boolean {
    const { layout, fields } = call
    if (layout.lowering.kind !== "query" || !layout.output) return false
    const token = wireNumber(fields.token)
    const value: WireObject = {}
    if (layout.cReturn === "enum.status") {
      value.returned = enumVal("enum.status", "success")
    }
    const adapter = layout.lowering.adapter
    if (adapter === "limits") {
      value.limits = defaultMockLimits()
    } else if (adapter === "info") {
      const outField = layout.output.fields.find((f) => f.type === "struct.adapter_info")!
      value[outField.name] = mockAdapterInfo()
    } else if (adapter === "has-feature" || adapter === "has-wgsl-feature") {
      value.returned = true
    } else {
      value.features = { features: [] }
    }
    const len = outputStruct(layout.output.payload, value)
    const buf = new Uint8Array(len)
    outputStruct(layout.output.payload, value, buf)
    const payload = this.#allocPayload(buf)
    this.#pushReply("query-result", token, 0, {
      opcode: layout.opcode,
      payload: { ...payload },
      length: len,
    })
    return true
  }

  #handleResourceCall(call: DecodedCall, result: WireHandle | null): void {
    const { layout, fields } = call
    const name = layout.name
    if (name === "device.create_buffer") {
      const desc = wireObject(fields.descriptor)
      const size = Number(desc.size as bigint)
      this.#buffers.set(handleKey(result!), {
        handle: result!,
        size,
        data: new Uint8Array(size),
        label: wireString(desc.label),
        pendingCancelToken: null,
      })
      return
    }
    if (name === "buffer.set_label") {
      const buf = this.#buffers.get(handleKey(wireHandle(fields.receiver)))
      if (buf) buf.label = wireString(fields.label)
      return
    }
    if (name === "queue.write_buffer") {
      const buf = this.#buffers.get(handleKey(wireHandle(fields.buffer)))
      assert.ok(buf, "Unknown buffer in writeBuffer")
      const offset = Number(fields.buffer_offset as bigint)
      const data = wireBytes(fields.data)
      this.stats.writeBufferCalls += 1
      if (data.byteLength > this.stats.maxWriteBufferChunk) {
        this.stats.maxWriteBufferChunk = data.byteLength
      }
      buf.data.set(data, offset)
      return
    }
    if (name === "queue.write_texture") {
      const data = wireBytes(fields.data)
      this.stats.writeTextureCalls += 1
      if (data.byteLength > this.stats.maxWriteTextureChunk) {
        this.stats.maxWriteTextureChunk = data.byteLength
      }
      return
    }
    if (name === "buffer.map_async") {
      this.#handleMapAsync(fields)
      return
    }
    if (name === "buffer.unmap") {
      const buf = this.#buffers.get(handleKey(wireHandle(fields.receiver)))
      if (buf && buf.pendingCancelToken !== null) {
        const tok = buf.pendingCancelToken
        buf.pendingCancelToken = null
        this.#pushReply("map-result", tok, 0, {
          status: enumVal("enum.map_async_status", "aborted"),
          message: "canceled before complete",
          payload: null,
          length: 0,
        })
      }
      return
    }
    if (name === "device.create_shader_module") {
      const desc = wireObject(fields.descriptor)
      const chain = wireArray(desc.next_in_chain)
      const wgsl = chain.length > 0 ? wireString(wireObject(wireObject(chain[0]).value).code) : ""
      this.#shaderLabels.set(handleKey(result!), wgsl)
      return
    }
    if (name === "shader_module.get_compilation_info") {
      this.#handleCompilationInfo(fields)
    }
  }

  #handleMapAsync(fields: WireObject): void {
    const buf = this.#buffers.get(handleKey(wireHandle(fields.receiver)))
    assert.ok(buf, "Unknown buffer in map_async")
    const token = wireNumber(fields.token)
    const offset = Number(fields.offset as bigint)
    const rawSize = fields.size as bigint
    const size = rawSize === 0xffffffffffffffffn ? buf.size - offset : Number(rawSize)
    this.stats.mapAsyncCalls += 1
    if (buf.label === "CANCEL_BEFORE_COMPLETE") {
      buf.pendingCancelToken = token
      return
    }
    const slice = buf.data.subarray(offset, offset + size)
    const payload = this.#allocPayload(slice)
    this.#pushReply("map-result", token, 0, {
      status: enumVal("enum.map_async_status", "success"),
      message: "",
      payload: { ...payload },
      length: slice.byteLength,
    })
  }

  #handleCompilationInfo(fields: WireObject): void {
    const token = wireNumber(fields.token)
    const code = this.#shaderLabels.get(handleKey(wireHandle(fields.receiver))) ?? ""
    const count = code.includes("LARGE_DIAGNOSTICS") ? 24 : 1
    const messages: WireObject[] = []
    for (let i = 0; i < count; i += 1) {
      messages.push({
        next_in_chain: [],
        message: `mock diagnostic #${i}: ${"x".repeat(120)}`,
        type: enumVal("enum.compilation_message_type", "info"),
        line_num: BigInt(i + 1),
        line_pos: 1n,
        offset: 0n,
        length: 4n,
      })
    }
    const value: WireObject = { next_in_chain: [], messages }
    const len = outputStruct("compilation_info", value)
    const bytes = new Uint8Array(len)
    outputStruct("compilation_info", value, bytes)
    const payload = this.#allocPayload(bytes)
    this.#pushReply("compilation-result", token, 0, {
      status: enumVal("enum.compilation_info_request_status", "success"),
      message: "",
      payload: { ...payload },
      length: len,
    })
  }

  #completions(
    connId: number,
    dstPtr: number,
    dstLen: number,
    _timeoutNs: bigint,
    outWrittenPtr: number,
  ): number {
    if (connId !== this.#connId) return MOCK_LIMITS.ERRNO_EBADF
    if (this.#replies.length === 0) {
      this.#memView().setUint32(outWrittenPtr, 0, true)
      return this.#closed ? MOCK_LIMITS.ERRNO_EPIPE : 0
    }
    const mem = this.#memU8()
    let written = 0
    while (this.#replies.length > 0) {
      const next = this.#replies[0]!
      if (written + next.bytes.byteLength > dstLen) {
        if (written === 0) return MOCK_LIMITS.ERRNO_ENOBUFS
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
    if (connId !== this.#connId || this.#closed) return MOCK_LIMITS.ERRNO_EPIPE
    const dv = this.#memView()
    const id = dv.getUint32(handlePtr, true)
    const generation = dv.getUint32(handlePtr + 4, true)
    this.stats.payloadCalls += 1
    if (id === 0 || generation === 0) {
      this.stats.zeroPayloadHandleCalls += 1
      return MOCK_LIMITS.ERRNO_EBADF
    }
    const slot = this.#payloads[id - 1]
    if (!slot || slot.consumed || slot.generation !== generation) {
      return MOCK_LIMITS.ERRNO_EBADF
    }
    if (dstLen < slot.bytes.byteLength) {
      return MOCK_LIMITS.ERRNO_ENOBUFS
    }
    this.#memU8().set(slot.bytes, dstPtr)
    slot.consumed = true
    return 0
  }
}
