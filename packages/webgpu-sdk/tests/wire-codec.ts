import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { runtimeBuildInputs } from "@waffle-os/runtime/tooling"

const WIRE_CONST = {
  COMMAND_HEADER_BYTES: 8,
  COMPLETION_HEADER_BYTES: 16,
  RECORD_ALIGN: 8,
  HANDLE_BYTES: 8,
  NULLABLE_STRING_NONE: 0xffffffff,
  MAX_COMPLETION_BYTES: 65536,
} as const

export interface WireHandle {
  readonly id: number
  readonly generation: number
}

export interface StreamCallSpec {
  readonly opcode: number
  readonly name: string
  readonly receiver: string
  readonly context: string
  readonly result:
    | { readonly kind: "void" }
    | { readonly kind: "handle"; readonly object: string; readonly source: string }
  readonly token: string | null
  readonly lowering: { readonly kind: string; readonly adapter?: string }
  readonly cReturn: string
}

export interface StreamFieldSpec {
  readonly name: string
  readonly type: string
  readonly optional: boolean
}

export interface StreamCompletionSpec {
  readonly name: string
  readonly kind: number
  readonly fields: readonly StreamFieldSpec[]
}

export interface StreamCOutputSpec {
  readonly adapter?: string
  readonly reply: string
  readonly payload?: string
  readonly fields: readonly StreamFieldSpec[] | readonly string[]
}

export interface StreamMetadata {
  readonly calls: readonly StreamCallSpec[]
  readonly completions: readonly StreamCompletionSpec[]
  readonly objectKinds: Readonly<Record<string, number>>
  readonly cOutput: Readonly<Record<string, StreamCOutputSpec>>
}

const RUNTIME_ROOT = runtimeBuildInputs().root
const STREAM_JSON_PATH = join(RUNTIME_ROOT, "browser/gpu/stream.json")
const STREAM_HEADER_PATH = join(RUNTIME_ROOT, "browser/gpu/generated/waffle_gpu_stream.h")

export const streamMetadata: StreamMetadata = JSON.parse(
  readFileSync(STREAM_JSON_PATH, "utf8"),
) as StreamMetadata

const CALLS_BY_OPCODE = new Map<number, StreamCallSpec>(
  streamMetadata.calls.map((call) => [call.opcode, call]),
)

const COMPLETIONS_BY_NAME = new Map<string, StreamCompletionSpec>(
  streamMetadata.completions.map((comp) => [comp.name, comp]),
)

export const OBJECT_KIND_BY_NUM = new Map<number, string>(
  Object.entries(streamMetadata.objectKinds).map(([kind, num]) => [num, kind]),
)

function parseStreamEnums(): ReadonlyMap<string, number> {
  const header = readFileSync(STREAM_HEADER_PATH, "utf8")
  const out = new Map<string, number>()
  const pattern = /^#define\s+(WAFFLE_GPU_(?:ENUM|BITFLAG)_[A-Z0-9_]+)\s+UINT64_C\((\d+)\)/gm
  for (const match of header.matchAll(pattern)) {
    const name = match[1]
    const raw = match[2]
    if (name && raw) {
      out.set(name, Number(raw))
    }
  }
  return out
}

const STREAM_ENUMS = parseStreamEnums()

export function gpuEnum(enumName: string, entryName: string): number {
  const key = `WAFFLE_GPU_ENUM_${enumName.replace(/^enum\./, "").toUpperCase()}_${entryName.toUpperCase()}`
  const value = STREAM_ENUMS.get(key)
  assert.ok(value !== undefined, `Missing stream enum ${key}`)
  return value
}

export function callByOpcode(opcode: number): StreamCallSpec {
  const spec = CALLS_BY_OPCODE.get(opcode)
  assert.ok(spec, `Unknown GPU wire opcode ${opcode}`)
  return spec
}

export function readRecordHeader(
  bytes: Uint8Array,
  offset = 0,
): { readonly opcode: number; readonly flags: number; readonly length: number } {
  assert.ok(offset + WIRE_CONST.COMMAND_HEADER_BYTES <= bytes.byteLength, "Truncated record header")
  const dv = new DataView(bytes.buffer, bytes.byteOffset + offset, WIRE_CONST.COMMAND_HEADER_BYTES)
  const opcode = dv.getUint16(0, true)
  const flags = dv.getUint16(2, true)
  const length = dv.getUint32(4, true)
  assert.ok(
    length >= WIRE_CONST.COMMAND_HEADER_BYTES && length % WIRE_CONST.RECORD_ALIGN === 0,
    `Invalid record length ${length}`,
  )
  assert.ok(offset + length <= bytes.byteLength, "Record length overflows buffer")
  return { opcode, flags, length }
}

export class WireCursor {
  readonly #bytes: Uint8Array
  readonly #view: DataView
  readonly #decoder = new TextDecoder("utf-8", { fatal: true })
  #offset: number

  constructor(bytes: Uint8Array, start = 0) {
    this.#bytes = bytes
    this.#view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    this.#offset = start
  }

  get offset(): number {
    return this.#offset
  }

  align(alignment: number): void {
    const target = Math.ceil(this.#offset / alignment) * alignment
    assert.ok(target <= this.#bytes.byteLength, "Alignment exceeds record bounds")
    while (this.#offset < target) {
      assert.equal(this.#bytes[this.#offset], 0, "Nonzero wire padding")
      this.#offset += 1
    }
  }

  u32(): number {
    this.align(4)
    assert.ok(this.#offset + 4 <= this.#bytes.byteLength, "Truncated u32")
    const val = this.#view.getUint32(this.#offset, true)
    this.#offset += 4
    return val
  }

  u64(): bigint {
    this.align(8)
    assert.ok(this.#offset + 8 <= this.#bytes.byteLength, "Truncated u64")
    const val = this.#view.getBigUint64(this.#offset, true)
    this.#offset += 8
    return val
  }

  bool(): boolean {
    const val = this.u32()
    assert.ok(val === 0 || val === 1, `Invalid bool ${val}`)
    return val === 1
  }

  handle(optional = false): WireHandle | null {
    const id = this.u32()
    const generation = this.u32()
    if (id === 0 && generation === 0 && optional) return null
    assert.ok(id > 0 && generation > 0, `Invalid wire handle (${id},${generation})`)
    return { id, generation }
  }

  token(): number {
    this.align(8)
    const tok = this.u32()
    const zero = this.u32()
    assert.ok(tok > 0 && zero === 0, `Invalid wire token (${tok},${zero})`)
    return tok
  }

  bytes(): Uint8Array {
    const length = this.u32()
    assert.ok(this.#offset + length <= this.#bytes.byteLength, "Truncated byte span")
    const slice = this.#bytes.subarray(this.#offset, this.#offset + length)
    this.#offset += length
    return slice
  }

  string(nullable = false): string | null {
    const length = this.u32()
    if (length === WIRE_CONST.NULLABLE_STRING_NONE && nullable) return null
    assert.ok(this.#offset + length <= this.#bytes.byteLength, "Truncated string")
    const text = this.#decoder.decode(this.#bytes.subarray(this.#offset, this.#offset + length))
    this.#offset += length
    this.align(4)
    return text
  }

  finish(): void {
    this.align(WIRE_CONST.RECORD_ALIGN)
    assert.equal(this.#offset, this.#bytes.byteLength, "Trailing bytes in wire record")
  }
}

export type CompletionFieldValue = number | WireHandle | string | null

type PreparedCompletionField = number | WireHandle | Uint8Array

function prepareField(
  field: StreamFieldSpec,
  value: CompletionFieldValue,
): PreparedCompletionField {
  if (field.type.startsWith("object.") || field.type === "handle") {
    if (field.optional && value === null) return { id: 0, generation: 0 }
    assert.ok(value !== null && typeof value === "object", `Expected handle for ${field.name}`)
    return value
  }
  if (field.type === "out_string") {
    assert.equal(typeof value, "string", `Expected string for ${field.name}`)
    return new TextEncoder().encode(value as string)
  }
  assert.equal(typeof value, "number", `Expected number for ${field.name}`)
  return value as number
}

function fieldEncodedBytes(field: PreparedCompletionField): number {
  if (typeof field === "number") return 4
  if (field instanceof Uint8Array) return 4 + Math.ceil(field.byteLength / 4) * 4
  return WIRE_CONST.HANDLE_BYTES
}

export function encodeCompletionBytes(
  name: string,
  token: number,
  status: number,
  values: Readonly<Record<string, CompletionFieldValue>>,
): Uint8Array {
  const spec = COMPLETIONS_BY_NAME.get(name)
  assert.ok(spec, `Unknown completion layout ${name}`)
  const prepared = spec.fields.map((field) => prepareField(field, values[field.name] ?? null))
  const bodyBytes = prepared.reduce<number>((sum, item) => sum + fieldEncodedBytes(item), 0)
  const total =
    Math.ceil((WIRE_CONST.COMPLETION_HEADER_BYTES + bodyBytes) / WIRE_CONST.RECORD_ALIGN) *
    WIRE_CONST.RECORD_ALIGN
  assert.ok(total <= WIRE_CONST.MAX_COMPLETION_BYTES, "Completion record exceeds capacity")

  const out = new Uint8Array(total)
  const dv = new DataView(out.buffer)
  dv.setUint32(0, spec.kind, true)
  dv.setUint32(4, total, true)
  dv.setUint32(8, token >>> 0, true)
  dv.setInt32(12, status, true)

  let offset = WIRE_CONST.COMPLETION_HEADER_BYTES
  for (const item of prepared) {
    if (typeof item === "number") {
      dv.setUint32(offset, item >>> 0, true)
      offset += 4
      continue
    }
    if (item instanceof Uint8Array) {
      dv.setUint32(offset, item.byteLength, true)
      offset += 4
      out.set(item, offset)
      offset += Math.ceil(item.byteLength / 4) * 4
      continue
    }
    dv.setUint32(offset, item.id >>> 0, true)
    dv.setUint32(offset + 4, item.generation >>> 0, true)
    offset += WIRE_CONST.HANDLE_BYTES
  }
  return out
}

class PayloadBuilder {
  #chunks: number[] = []

  align(alignment: number): void {
    while (this.#chunks.length % alignment !== 0) {
      this.#chunks.push(0)
    }
  }

  u32(val: number): void {
    this.align(4)
    const v = val >>> 0
    this.#chunks.push(v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff)
  }

  u64(val: bigint): void {
    this.align(8)
    for (let shift = 0n; shift < 64n; shift += 8n) {
      this.#chunks.push(Number((val >> shift) & 0xffn))
    }
  }

  string(text: string): void {
    const encoded = new TextEncoder().encode(text)
    this.u32(encoded.byteLength)
    for (const byte of encoded) this.#chunks.push(byte)
    this.align(4)
  }

  toBytes(): Uint8Array {
    return new Uint8Array(this.#chunks)
  }
}

export function encodeMockLimitsPayload(): Uint8Array {
  const b = new PayloadBuilder()
  b.u32(gpuEnum("enum.status", "success"))
  b.u32(0) /* nextInChain = 0 */
  b.u32(256) /* maxTextureDimension1D */
  b.u32(8192) /* maxTextureDimension2D */
  b.u32(256) /* maxTextureDimension3D */
  b.u32(256) /* maxTextureArrayLayers */
  b.u32(256) /* maxBindGroups */
  b.u32(256) /* maxBindGroupsPlusVertexBuffers */
  b.u32(256) /* maxBindingsPerBindGroup */
  b.u32(256) /* maxDynamicUniformBuffersPerPipelineLayout */
  b.u32(256) /* maxDynamicStorageBuffersPerPipelineLayout */
  b.u32(256) /* maxSampledTexturesPerShaderStage */
  b.u32(256) /* maxSamplersPerShaderStage */
  b.u32(256) /* maxStorageBuffersPerShaderStage */
  b.u32(256) /* maxStorageTexturesPerShaderStage */
  b.u32(256) /* maxUniformBuffersPerShaderStage */
  b.u64(BigInt(1024 * 1024 * 1024)) /* maxUniformBufferBindingSize */
  b.u64(BigInt(1024 * 1024 * 1024)) /* maxStorageBufferBindingSize */
  b.u32(256) /* minUniformBufferOffsetAlignment */
  b.u32(256) /* minStorageBufferOffsetAlignment */
  b.u32(256) /* maxVertexBuffers */
  b.u64(BigInt(1024 * 1024 * 1024)) /* maxBufferSize */
  b.u32(256) /* maxVertexAttributes */
  b.u32(256) /* maxVertexBufferArrayStride */
  b.u32(256) /* maxInterStageShaderVariables */
  b.u32(256) /* maxColorAttachments */
  b.u32(256) /* maxColorAttachmentBytesPerSample */
  b.u32(256) /* maxComputeWorkgroupStorageSize */
  b.u32(256) /* maxComputeInvocationsPerWorkgroup */
  b.u32(256) /* maxComputeWorkgroupSizeX */
  b.u32(256) /* maxComputeWorkgroupSizeY */
  b.u32(256) /* maxComputeWorkgroupSizeZ */
  b.u32(256) /* maxComputeWorkgroupsPerDimension */
  b.u32(256) /* maxImmediateSize */
  return b.toBytes()
}

export function encodeMockAdapterInfoPayload(): Uint8Array {
  const b = new PayloadBuilder()
  b.u32(gpuEnum("enum.status", "success"))
  b.u32(0) /* nextInChain = 0 */
  b.string("waffle-mock")
  b.string("mock-gpu")
  b.string("mock-adapter")
  b.string("Deterministic Mock WebGPU Service")
  b.u32(gpuEnum("enum.backend_type", "WebGPU"))
  b.u32(gpuEnum("enum.adapter_type", "unknown"))
  b.u32(0) /* vendorID */
  b.u32(0) /* deviceID */
  b.u32(4) /* subgroupMinSize */
  b.u32(32) /* subgroupMaxSize */
  return b.toBytes()
}

export function gpuBitflag(flagName: string, entryName: string): number {
  const key = `WAFFLE_GPU_BITFLAG_${flagName.toUpperCase()}_${entryName.toUpperCase()}`
  const value = STREAM_ENUMS.get(key)
  assert.ok(value !== undefined, `Missing stream bitflag ${key}`)
  return value
}

/** The bridge's capability reply, with a macOS-style bgra8unorm preferred canvas format first. */
export function encodeMockSurfaceCapabilitiesPayload(): Uint8Array {
  const b = new PayloadBuilder()
  b.u32(gpuEnum("enum.status", "success"))
  b.u32(0) /* nextInChain = 0 */
  const usages = ["copy_src", "copy_dst", "texture_binding", "render_attachment"]
  b.u64(BigInt(usages.reduce((bits, usage) => bits | gpuBitflag("texture_usage", usage), 0)))
  const lists = [
    ["texture_format", ["BGRA8_unorm", "RGBA8_unorm", "RGBA16_float"]],
    ["present_mode", ["fifo", "mailbox"]],
    ["composite_alpha_mode", ["opaque", "premultiplied"]],
  ] as const
  for (const [enumName, entries] of lists) {
    b.u32(entries.length)
    for (const entry of entries) b.u32(gpuEnum(`enum.${enumName}`, entry))
  }
  return b.toBytes()
}

export function encodeMockHasFeaturePayload(hasFeature: boolean): Uint8Array {
  const b = new PayloadBuilder()
  b.u32(hasFeature ? 1 : 0)
  return b.toBytes()
}

export function encodeMockFeatureListPayload(features: readonly number[]): Uint8Array {
  const b = new PayloadBuilder()
  b.u32(features.length)
  for (const feat of features) b.u32(feat)
  return b.toBytes()
}

export function encodeMockCompilationInfoPayload(count: number): Uint8Array {
  const b = new PayloadBuilder()
  b.u32(0) /* nextInChain = 0 */
  b.u32(count)
  const msgType = gpuEnum("enum.compilation_message_type", "info")
  for (let i = 0; i < count; i += 1) {
    b.u32(0) /* message nextInChain = 0 */
    b.string(`mock diagnostic #${i}: ${"x".repeat(120)}`)
    b.u32(msgType)
    b.u64(BigInt(i + 1)) /* lineNum */
    b.u64(1n) /* linePos */
    b.u64(0n) /* offset */
    b.u64(4n) /* length */
  }
  return b.toBytes()
}
