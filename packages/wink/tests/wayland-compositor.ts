import type {
  DisplayGpuBinding,
  DisplayGpuClient,
  DisplaySurface,
  LocalSocketEvent,
  RuntimeLocalListener,
} from "@waffle-os/runtime"

const WL = {
  DISPLAY_ID: 1,
  GLOBAL_COMPOSITOR: 1,
  GLOBAL_XDG_WM_BASE: 2,
  GLOBAL_WEBGPU_MANAGER: 3,
  DISPLAY_SYNC: 0,
  DISPLAY_GET_REGISTRY: 1,
  DISPLAY_EVENT_DELETE_ID: 1,
  CALLBACK_EVENT_DONE: 0,
  REGISTRY_BIND: 0,
  REGISTRY_EVENT_GLOBAL: 0,
  COMPOSITOR_CREATE_SURFACE: 0,
  XDG_WM_BASE_GET_SURFACE: 2,
  XDG_WM_BASE_PONG: 3,
  XDG_WM_BASE_EVENT_PING: 0,
  XDG_SURFACE_GET_TOPLEVEL: 1,
  XDG_SURFACE_ACK_CONFIGURE: 4,
  XDG_SURFACE_EVENT_CONFIGURE: 0,
  XDG_TOPLEVEL_EVENT_CONFIGURE: 0,
  XDG_TOPLEVEL_EVENT_CLOSE: 1,
  SURFACE_ATTACH: 1,
  SURFACE_FRAME: 3,
  SURFACE_COMMIT: 6,
  BUFFER_DESTROY: 0,
  BUFFER_EVENT_RELEASE: 0,
  GPU_MGR_DESTROY: 0,
  GPU_MGR_GET_SURFACE: 1,
  GPU_SURF_DESTROY: 0,
  GPU_SURF_REDEEM_TICKET: 1,
  GPU_SURF_ABANDON_TICKET: 2,
  GPU_SURF_EVENT_BOUND: 0,
  GPU_SURF_EVENT_REVOKED: 1,
  REVOKE_SURFACE_LOST: 0,
  REVOKE_GRANT_REVOKED: 1,
  REVOKE_RESIZED: 2,
} as const

export const WAYLAND_REVOKE_REASON = {
  SURFACE_LOST: WL.REVOKE_SURFACE_LOST,
  GRANT_REVOKED: WL.REVOKE_GRANT_REVOKED,
  RESIZED: WL.REVOKE_RESIZED,
} as const

export type WaylandRevokeReason = (typeof WAYLAND_REVOKE_REASON)[keyof typeof WAYLAND_REVOKE_REASON]

const OBJ_KIND = {
  DISPLAY: "display",
  REGISTRY: "registry",
  COMPOSITOR: "compositor",
  XDG_WM_BASE: "xdg_wm_base",
  WL_SURFACE: "wl_surface",
  XDG_SURFACE: "xdg_surface",
  XDG_TOPLEVEL: "xdg_toplevel",
  GPU_MANAGER: "gpu_manager",
  GPU_SURFACE: "gpu_surface",
  WL_BUFFER: "wl_buffer",
} as const

type ObjKind = (typeof OBJ_KIND)[keyof typeof OBJ_KIND]

const WL_IFACE = {
  COMPOSITOR: "wl_compositor",
  XDG_WM_BASE: "xdg_wm_base",
  WEBGPU_MANAGER: "waffle_webgpu_manager_v1",
} as const

const NO_ACTIVE_CLIENT = -1
const DISCONNECTED_ERRNO = -1
const WL_OPCODE_MASK = 0xffff
const WL_HEADER_BYTES = 8
const WL_RECV_CHUNK_BYTES = 16384
const WL_COMPOSITOR_VER = 4
const WL_SINGLE_VER = 1
const WASI_ECONNRESET = 15
const BINDING_UNAVAILABLE_ERR = "GPU binding or frame unavailable"
const BINDING_REVOKED_ERR = "GPU binding revoked"

export interface FrameSize {
  readonly width: number
  readonly height: number
}

interface FrameWaiter {
  readonly resolve: (info: FrameSize) => void
  readonly reject: (error: unknown) => void
}

interface CountWaiter {
  readonly resolve: () => void
  readonly reject: (error: unknown) => void
}

interface RedeemedBuffer {
  readonly bufferId: number
  readonly ticket: number
  readonly width: number
  readonly height: number
  readonly binding: DisplayGpuBinding
}

interface DeferredRevocation {
  readonly client: DisplayGpuClient
  readonly error: unknown
}

type SocketReply = Extract<LocalSocketEvent, { op: "reply" }>

export interface WinkWaylandCompositorOptions {
  readonly failBindAttempt?: number
  readonly autoFrameCallbacks?: boolean
}

interface CompositorState {
  readonly listener: RuntimeLocalListener
  readonly displaySurface: DisplaySurface
  readonly waitGpuClient: () => Promise<DisplayGpuClient>
  readonly failBindAttempt: number
  readonly autoFrameCallbacks: boolean
  bindAttempts: number
  pongCount: number
  reqId: number
  activeClient: number
  recvBuf: Uint8Array
  readonly objects: Map<number, ObjKind>
  readonly buffers: Map<number, RedeemedBuffer>
  peakBuffers: number
  wmBaseId: number
  xdgSurfaceId: number
  xdgToplevelId: number
  gpuSurfaceId: number
  activeBinding: DisplayGpuBinding | null
  activeGpuClient: DisplayGpuClient | null
  closeSent: boolean
  closeWithNextFrame: boolean
  closing: boolean
  fatalError: unknown
  pendingBufferId: number
  readonly pendingFrameCallbacks: number[]
  readonly committedFrameCallbacks: number[]
  readonly frameCallbackRafIds: Set<number>
  readonly pendingSendChunks: Uint8Array[]
  sendFlushScheduled: boolean
  initialConfigured: boolean
  nextSerial: number
  nextResizeGen: number
  pendingResizeSerial: number
  frameCount: number
  readonly frameWaiters: Map<number, FrameWaiter>
  readonly bindWaiters: Map<number, CountWaiter>
  readonly pongWaiters: Map<number, CountWaiter>
  readonly publishedFrames: Map<number, FrameSize>
  readonly pendingReplies: Map<number, (ev: SocketReply) => void>
  readonly pendingDisposals: Set<Promise<void>>
  readonly pendingTeardownRevocations: DeferredRevocation[]
  readonly recvLoops: Set<Promise<void>>
  pumpChain: Promise<void>
  sendChain: Promise<void>
}

export interface WinkWaylandCompositor {
  sendPing(): void
  sendResize(width: number, height: number): void
  flushFrameCallbacks(): void
  revokeBinding(reason: WaylandRevokeReason): Promise<void>
  getBindAttempts(): number
  /* The most buffers the client had at once. */
  getPeakBuffers(): number
  waitForBindAttempt(attempt: number): Promise<void>
  waitForPong(count: number): Promise<void>
  sendClose(): void
  /* Closes the window while a frame it committed waits to be shown. */
  sendCloseWithNextFrame(): void
  waitForFrame(frameNumber: number): Promise<FrameSize>
  close(): Promise<void>
}

function encodeMessage(objectId: number, opcode: number, payload: Uint8Array): Uint8Array {
  const total = WL_HEADER_BYTES + payload.byteLength
  const out = new Uint8Array(total)
  const dv = new DataView(out.buffer)
  dv.setUint32(0, objectId, true)
  dv.setUint32(4, ((total << 16) | (opcode & WL_OPCODE_MASK)) >>> 0, true)
  out.set(payload, WL_HEADER_BYTES)
  return out
}

function u32Words(words: readonly number[]): Uint8Array {
  const out = new Uint8Array(words.length * 4)
  const dv = new DataView(out.buffer)
  for (let i = 0; i < words.length; i += 1) {
    dv.setUint32(i * 4, words[i]! >>> 0, true)
  }
  return out
}

function encodeRegistryGlobal(
  registryId: number,
  globalName: number,
  iface: string,
  version: number,
): Uint8Array {
  const raw = new TextEncoder().encode(`${iface}\0`)
  const padded = Math.ceil(raw.byteLength / 4) * 4
  const payload = new Uint8Array(12 + padded)
  const dv = new DataView(payload.buffer)
  dv.setUint32(0, globalName, true)
  dv.setUint32(4, raw.byteLength, true)
  payload.set(raw, 8)
  dv.setUint32(8 + padded, version, true)
  return encodeMessage(registryId, WL.REGISTRY_EVENT_GLOBAL, payload)
}

function readWlString(
  dv: DataView,
  u8: Uint8Array,
  offset: number,
): { text: string; next: number } {
  const len = dv.getUint32(offset, true)
  const strEnd = len > 0 ? offset + 4 + len - 1 : offset + 4
  const text = new TextDecoder().decode(u8.subarray(offset + 4, strEnd))
  const padded = Math.ceil(len / 4) * 4
  return { text, next: offset + 4 + padded }
}

function isTeardownBindingError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  return error.message === BINDING_UNAVAILABLE_ERR || error.message === BINDING_REVOKED_ERR
}

function resolveCountWaiters(waiters: Map<number, CountWaiter>, current: number): void {
  for (const [target, waiter] of waiters) {
    if (target > current) continue
    waiters.delete(target)
    waiter.resolve()
  }
}

function rejectCountWaiters(waiters: Map<number, CountWaiter>, error: unknown): void {
  for (const [target, waiter] of waiters) {
    waiters.delete(target)
    waiter.reject(error)
  }
}

function recordFatalError(state: CompositorState, error: unknown): void {
  if (state.fatalError === null) state.fatalError = error
  for (const [seq, waiter] of state.frameWaiters) {
    state.frameWaiters.delete(seq)
    waiter.reject(error)
  }
  rejectCountWaiters(state.bindWaiters, error)
  rejectCountWaiters(state.pongWaiters, error)
}

function flushLiveClientRevocations(state: CompositorState, client: DisplayGpuClient): void {
  let liveFailure: unknown = null
  for (let i = state.pendingTeardownRevocations.length - 1; i >= 0; i -= 1) {
    const entry = state.pendingTeardownRevocations[i]!
    if (entry.client !== client && entry.client.signal !== client.signal) continue
    state.pendingTeardownRevocations.splice(i, 1)
    if (entry.client.signal.aborted) continue
    recordFatalError(state, entry.error)
    if (liveFailure === null) liveFailure = entry.error
  }
  if (liveFailure !== null) throw liveFailure
}

function handleDisposeFailure(
  state: CompositorState,
  client: DisplayGpuClient | null,
  allowTeardownRevoke: boolean,
  error: unknown,
): void {
  if (!allowTeardownRevoke || !client || !isTeardownBindingError(error)) {
    throw error
  }
  if (client.signal.aborted) return
  state.pendingTeardownRevocations.push({ client, error })
}

function disposeActiveBinding(state: CompositorState, allowTeardownRevoke: boolean): Promise<void> {
  const old = state.activeBinding
  const client = state.activeGpuClient
  if (!old) return Promise.resolve()
  state.activeBinding = null
  state.activeGpuClient = null
  const task = old
    .dispose()
    .catch((error: unknown) => handleDisposeFailure(state, client, allowTeardownRevoke, error))
    .finally(() => {
      state.pendingDisposals.delete(task)
    })
  state.pendingDisposals.add(task)
  return task
}

function socketRpc(state: CompositorState, payload: Record<string, unknown>): Promise<SocketReply> {
  const id = state.reqId++
  return new Promise((resolve) => {
    state.pendingReplies.set(id, resolve)
    state.listener.port.postMessage({ ...payload, id })
  })
}

async function performSendBytes(
  state: CompositorState,
  client: number,
  bytes: Uint8Array,
): Promise<void> {
  if (state.activeClient !== client || state.closing) return
  const reply = await socketRpc(state, { op: "send", client, data: bytes })
  if (reply.errno !== 0 && !state.closing && !state.closeSent) {
    throw new Error(`Wayland socket send failed with errno ${reply.errno}`)
  }
}

function recordSendError(state: CompositorState, error: unknown): void {
  if (!state.closing) recordFatalError(state, error)
}

function concatByteChunks(chunks: readonly Uint8Array[]): Uint8Array {
  if (chunks.length === 1) return chunks[0]!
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

async function flushPendingSends(state: CompositorState, client: number): Promise<void> {
  state.sendFlushScheduled = false
  if (state.pendingSendChunks.length === 0) return
  const chunks = state.pendingSendChunks.splice(0)
  await performSendBytes(state, client, concatByteChunks(chunks))
}

function sendBytes(state: CompositorState, bytes: Uint8Array): void {
  const client = state.activeClient
  if (client === NO_ACTIVE_CLIENT || state.closing) return
  state.pendingSendChunks.push(bytes)
  if (state.sendFlushScheduled) return
  state.sendFlushScheduled = true
  state.sendChain = state.sendChain
    .then(() => flushPendingSends(state, client))
    .catch((error: unknown) => recordSendError(state, error))
}

async function performSendClose(
  state: CompositorState,
  client: number,
  bytes: Uint8Array,
): Promise<void> {
  if (state.activeClient !== client || state.closing) return
  state.closeSent = true
  const reply = await socketRpc(state, { op: "send", client, data: bytes })
  if (reply.errno === 0) return
  if (!state.closing) {
    throw new Error(`Wayland close event send failed with errno ${reply.errno}`)
  }
}

function sendCloseEvent(state: CompositorState): void {
  if (state.xdgToplevelId === 0) return
  const client = state.activeClient
  if (client === NO_ACTIVE_CLIENT || state.closing) return
  const bytes = encodeMessage(state.xdgToplevelId, WL.XDG_TOPLEVEL_EVENT_CLOSE, new Uint8Array(0))
  state.sendChain = state.sendChain
    .then(() => performSendClose(state, client, bytes))
    .catch((error: unknown) => recordSendError(state, error))
}

function sendConfigure(
  state: CompositorState,
  width: number,
  height: number,
  isResize: boolean,
): void {
  if (state.xdgToplevelId === 0 || state.xdgSurfaceId === 0) return
  const serial = state.nextSerial++
  if (isResize) state.pendingResizeSerial = serial
  sendBytes(
    state,
    encodeMessage(
      state.xdgToplevelId,
      WL.XDG_TOPLEVEL_EVENT_CONFIGURE,
      u32Words([width, height, 0]),
    ),
  )
  sendBytes(
    state,
    encodeMessage(state.xdgSurfaceId, WL.XDG_SURFACE_EVENT_CONFIGURE, u32Words([serial])),
  )
}

function handleDisplayReq(state: CompositorState, opcode: number, dv: DataView): void {
  if (opcode === WL.DISPLAY_SYNC) {
    const cbId = dv.getUint32(8, true)
    sendBytes(state, encodeMessage(cbId, WL.CALLBACK_EVENT_DONE, u32Words([0])))
    sendBytes(state, encodeMessage(WL.DISPLAY_ID, WL.DISPLAY_EVENT_DELETE_ID, u32Words([cbId])))
    return
  }
  if (opcode !== WL.DISPLAY_GET_REGISTRY) return
  const regId = dv.getUint32(8, true)
  state.objects.set(regId, OBJ_KIND.REGISTRY)
  sendBytes(
    state,
    encodeRegistryGlobal(regId, WL.GLOBAL_COMPOSITOR, WL_IFACE.COMPOSITOR, WL_COMPOSITOR_VER),
  )
  sendBytes(
    state,
    encodeRegistryGlobal(regId, WL.GLOBAL_XDG_WM_BASE, WL_IFACE.XDG_WM_BASE, WL_SINGLE_VER),
  )
  sendBytes(
    state,
    encodeRegistryGlobal(regId, WL.GLOBAL_WEBGPU_MANAGER, WL_IFACE.WEBGPU_MANAGER, WL_SINGLE_VER),
  )
}

function handleRegistryBind(state: CompositorState, dv: DataView, u8: Uint8Array): void {
  const { text, next } = readWlString(dv, u8, 12)
  const newId = dv.getUint32(next + 4, true)
  if (text === WL_IFACE.COMPOSITOR) {
    state.objects.set(newId, OBJ_KIND.COMPOSITOR)
    return
  }
  if (text === WL_IFACE.XDG_WM_BASE) {
    state.wmBaseId = newId
    state.objects.set(newId, OBJ_KIND.XDG_WM_BASE)
    return
  }
  if (text === WL_IFACE.WEBGPU_MANAGER) {
    state.objects.set(newId, OBJ_KIND.GPU_MANAGER)
  }
}

async function handleGpuGetSurface(state: CompositorState, newId: number): Promise<void> {
  state.objects.set(newId, OBJ_KIND.GPU_SURFACE)
  state.gpuSurfaceId = newId
  await disposeActiveBinding(state, false)
  state.bindAttempts += 1
  if (state.failBindAttempt > 0 && state.bindAttempts === state.failBindAttempt) {
    sendBytes(state, encodeMessage(newId, WL.GPU_SURF_EVENT_REVOKED, u32Words([WL.REVOKE_RESIZED])))
    return
  }
  const gpuClient = await state.waitGpuClient()
  flushLiveClientRevocations(state, gpuClient)
  const binding = await gpuClient.bind(state.displaySurface, state.nextResizeGen++)
  state.activeBinding = binding
  state.activeGpuClient = gpuClient
  sendBytes(
    state,
    encodeMessage(newId, WL.GPU_SURF_EVENT_BOUND, u32Words([binding.id, binding.resizeGeneration])),
  )
  resolveCountWaiters(state.bindWaiters, state.bindAttempts)
}

async function revokeBinding(state: CompositorState, reason: WaylandRevokeReason): Promise<void> {
  if (state.gpuSurfaceId !== 0) {
    sendBytes(
      state,
      encodeMessage(state.gpuSurfaceId, WL.GPU_SURF_EVENT_REVOKED, u32Words([reason])),
    )
  }
  await disposeActiveBinding(state, false)
  await state.sendChain
}

function sendFrameCallbackDone(state: CompositorState, callbacks: readonly number[]): void {
  if (callbacks.length === 0 || state.closing || state.closeSent) return
  const nowMs = Math.round(performance.now()) >>> 0
  for (const cbId of callbacks) {
    sendBytes(state, encodeMessage(cbId, WL.CALLBACK_EVENT_DONE, u32Words([nowMs])))
    sendBytes(state, encodeMessage(WL.DISPLAY_ID, WL.DISPLAY_EVENT_DELETE_ID, u32Words([cbId])))
  }
}

function retireOrQueueFrameCallbacks(state: CompositorState, callbacks: readonly number[]): void {
  if (callbacks.length === 0) return
  if (!state.autoFrameCallbacks) {
    for (const cbId of callbacks) {
      state.committedFrameCallbacks.push(cbId)
    }
    return
  }
  const rafId = requestAnimationFrame(() => {
    state.frameCallbackRafIds.delete(rafId)
    sendFrameCallbackDone(state, callbacks)
  })
  state.frameCallbackRafIds.add(rafId)
}

/* Whether the frame was shown. A client told to close destroys its surface, and with it a frame
 * that still waits for the next tick. */
async function showFrame(state: CompositorState, buf: RedeemedBuffer): Promise<boolean> {
  const shown = buf.binding.commit(buf.ticket)
  if (state.closeWithNextFrame) {
    state.closeWithNextFrame = false
    sendCloseEvent(state)
  }
  try {
    await shown
    return true
  } catch (error) {
    if (!state.closeSent || !isTeardownBindingError(error)) throw error
    return false
  }
}

async function handleSurfaceCommit(state: CompositorState): Promise<void> {
  if (!state.initialConfigured) {
    state.initialConfigured = true
    sendConfigure(state, 0, 0, false)
    return
  }
  const callbacks = state.pendingFrameCallbacks.splice(0)
  if (state.pendingBufferId === 0) {
    retireOrQueueFrameCallbacks(state, callbacks)
    return
  }
  const buf = state.buffers.get(state.pendingBufferId)
  state.pendingBufferId = 0
  if (!buf) {
    retireOrQueueFrameCallbacks(state, callbacks)
    return
  }
  if (state.activeGpuClient) flushLiveClientRevocations(state, state.activeGpuClient)
  if (!(await showFrame(state, buf))) return
  sendBytes(state, encodeMessage(buf.bufferId, WL.BUFFER_EVENT_RELEASE, new Uint8Array(0)))
  retireOrQueueFrameCallbacks(state, callbacks)
  state.frameCount += 1
  const info: FrameSize = { width: buf.width, height: buf.height }
  state.publishedFrames.set(state.frameCount, info)
  const waiter = state.frameWaiters.get(state.frameCount)
  if (!waiter) return
  state.frameWaiters.delete(state.frameCount)
  waiter.resolve(info)
}

async function handleAckConfigure(state: CompositorState, serial: number): Promise<void> {
  if (state.pendingResizeSerial === 0 || serial !== state.pendingResizeSerial) return
  state.pendingResizeSerial = 0
  if (state.gpuSurfaceId !== 0) {
    sendBytes(
      state,
      encodeMessage(state.gpuSurfaceId, WL.GPU_SURF_EVENT_REVOKED, u32Words([WL.REVOKE_RESIZED])),
    )
  }
  await disposeActiveBinding(state, false)
}

async function handleXdgSurfaceReq(
  state: CompositorState,
  opcode: number,
  dv: DataView,
): Promise<void> {
  if (opcode === WL.XDG_SURFACE_GET_TOPLEVEL) {
    state.xdgToplevelId = dv.getUint32(8, true)
    state.objects.set(state.xdgToplevelId, OBJ_KIND.XDG_TOPLEVEL)
    return
  }
  if (opcode === WL.XDG_SURFACE_ACK_CONFIGURE) {
    await handleAckConfigure(state, dv.getUint32(8, true))
  }
}

async function handleWlSurfaceReq(
  state: CompositorState,
  opcode: number,
  dv: DataView,
): Promise<void> {
  if (opcode === WL.SURFACE_ATTACH) {
    state.pendingBufferId = dv.getUint32(8, true)
    return
  }
  if (opcode === WL.SURFACE_FRAME) {
    state.pendingFrameCallbacks.push(dv.getUint32(8, true))
    return
  }
  if (opcode === WL.SURFACE_COMMIT) {
    await handleSurfaceCommit(state)
  }
}

async function handleGpuManagerReq(
  state: CompositorState,
  objectId: number,
  opcode: number,
  dv: DataView,
): Promise<void> {
  if (opcode === WL.GPU_MGR_GET_SURFACE) {
    await handleGpuGetSurface(state, dv.getUint32(8, true))
    return
  }
  if (opcode === WL.GPU_MGR_DESTROY) {
    state.objects.delete(objectId)
    sendBytes(state, encodeMessage(WL.DISPLAY_ID, WL.DISPLAY_EVENT_DELETE_ID, u32Words([objectId])))
  }
}

async function handleGpuSurfaceReq(
  state: CompositorState,
  objectId: number,
  opcode: number,
  dv: DataView,
): Promise<void> {
  if (opcode === WL.GPU_SURF_DESTROY) {
    state.objects.delete(objectId)
    if (state.gpuSurfaceId === objectId) state.gpuSurfaceId = 0
    /* Guest surface destroy can race runtime_gpu.close() during clean process teardown. */
    await disposeActiveBinding(state, true)
    sendBytes(state, encodeMessage(WL.DISPLAY_ID, WL.DISPLAY_EVENT_DELETE_ID, u32Words([objectId])))
    return
  }
  if (!state.activeBinding) return
  if (opcode === WL.GPU_SURF_REDEEM_TICKET) {
    const bufferId = dv.getUint32(8, true)
    const ticket = dv.getUint32(12, true)
    const width = dv.getUint32(20, true)
    const height = dv.getUint32(24, true)
    state.objects.set(bufferId, OBJ_KIND.WL_BUFFER)
    state.buffers.set(bufferId, { bufferId, ticket, width, height, binding: state.activeBinding })
    state.peakBuffers = Math.max(state.peakBuffers, state.buffers.size)
    return
  }
  if (opcode === WL.GPU_SURF_ABANDON_TICKET) {
    await state.activeBinding.abandon(dv.getUint32(8, true))
  }
}

async function dispatchMessage(
  state: CompositorState,
  objectId: number,
  opcode: number,
  msgBytes: Uint8Array,
): Promise<void> {
  const dv = new DataView(msgBytes.buffer, msgBytes.byteOffset, msgBytes.byteLength)
  const kind = state.objects.get(objectId)
  if (kind === OBJ_KIND.DISPLAY) {
    handleDisplayReq(state, opcode, dv)
    return
  }
  if (kind === OBJ_KIND.REGISTRY && opcode === WL.REGISTRY_BIND) {
    handleRegistryBind(state, dv, msgBytes)
    return
  }
  if (kind === OBJ_KIND.COMPOSITOR && opcode === WL.COMPOSITOR_CREATE_SURFACE) {
    state.objects.set(dv.getUint32(8, true), OBJ_KIND.WL_SURFACE)
    return
  }
  if (kind === OBJ_KIND.XDG_WM_BASE) {
    if (opcode === WL.XDG_WM_BASE_GET_SURFACE) {
      state.xdgSurfaceId = dv.getUint32(8, true)
      state.objects.set(state.xdgSurfaceId, OBJ_KIND.XDG_SURFACE)
      return
    }
    if (opcode === WL.XDG_WM_BASE_PONG) {
      state.pongCount += 1
      resolveCountWaiters(state.pongWaiters, state.pongCount)
    }
    return
  }
  if (kind === OBJ_KIND.XDG_SURFACE) {
    await handleXdgSurfaceReq(state, opcode, dv)
    return
  }
  if (kind === OBJ_KIND.WL_SURFACE) {
    await handleWlSurfaceReq(state, opcode, dv)
    return
  }
  if (kind === OBJ_KIND.GPU_MANAGER) {
    await handleGpuManagerReq(state, objectId, opcode, dv)
    return
  }
  if (kind === OBJ_KIND.GPU_SURFACE) {
    await handleGpuSurfaceReq(state, objectId, opcode, dv)
    return
  }
  if (kind === OBJ_KIND.WL_BUFFER && opcode === WL.BUFFER_DESTROY) {
    state.buffers.delete(objectId)
    state.objects.delete(objectId)
    sendBytes(state, encodeMessage(WL.DISPLAY_ID, WL.DISPLAY_EVENT_DELETE_ID, u32Words([objectId])))
  }
}

async function consumeRecvBuffer(state: CompositorState): Promise<void> {
  while (state.recvBuf.byteLength >= WL_HEADER_BYTES) {
    const dv = new DataView(
      state.recvBuf.buffer,
      state.recvBuf.byteOffset,
      state.recvBuf.byteLength,
    )
    const objectId = dv.getUint32(0, true)
    const sizeOp = dv.getUint32(4, true)
    const size = sizeOp >>> 16
    const opcode = sizeOp & WL_OPCODE_MASK
    if (size < WL_HEADER_BYTES || state.recvBuf.byteLength < size) break
    const msg = state.recvBuf.slice(0, size)
    state.recvBuf = state.recvBuf.slice(size)
    await dispatchMessage(state, objectId, opcode, msg)
  }
}

function appendRecvBytes(state: CompositorState, chunk: Uint8Array): void {
  const combined = new Uint8Array(state.recvBuf.byteLength + chunk.byteLength)
  combined.set(state.recvBuf, 0)
  combined.set(chunk, state.recvBuf.byteLength)
  state.recvBuf = combined
}

async function runRecvLoop(state: CompositorState, client: number): Promise<void> {
  while (state.activeClient === client && !state.closing) {
    const reply = await socketRpc(state, {
      op: "receive",
      client,
      length: WL_RECV_CHUNK_BYTES,
      capacity: 0,
    })
    if (state.closing) break
    if (reply.errno === WASI_ECONNRESET && state.closeSent) break
    if (reply.errno !== 0) {
      throw new Error(`Wayland socket receive failed with errno ${reply.errno}`)
    }
    if (!reply.data || reply.data.byteLength === 0) break
    appendRecvBytes(state, reply.data)
    state.pumpChain = state.pumpChain.then(() => consumeRecvBuffer(state))
    await state.pumpChain
  }
}

function startRecvLoop(state: CompositorState, client: number): void {
  const loop = runRecvLoop(state, client)
    .catch((error: unknown) => recordFatalError(state, error))
    .finally(() => {
      state.recvLoops.delete(loop)
    })
  state.recvLoops.add(loop)
}

async function collectSettledErrors(
  state: CompositorState,
  tasks: readonly Promise<unknown>[],
): Promise<void> {
  const results = await Promise.allSettled(tasks)
  for (const res of results) {
    if (res.status !== "rejected") continue
    recordFatalError(state, res.reason)
  }
}

function flushRemainingTeardownRevocations(state: CompositorState): void {
  for (const entry of state.pendingTeardownRevocations) {
    if (entry.client.signal.aborted) continue
    recordFatalError(state, entry.error)
  }
  state.pendingTeardownRevocations.length = 0
}

async function closeCompositor(state: CompositorState): Promise<void> {
  const initialDisposal = disposeActiveBinding(state, true)
  state.closing = true
  state.activeClient = NO_ACTIVE_CLIENT
  for (const rafId of state.frameCallbackRafIds) {
    cancelAnimationFrame(rafId)
  }
  state.frameCallbackRafIds.clear()
  state.pendingFrameCallbacks.length = 0
  state.committedFrameCallbacks.length = 0
  state.pendingSendChunks.length = 0
  state.sendFlushScheduled = false
  for (const [id, resolve] of state.pendingReplies) {
    state.pendingReplies.delete(id)
    resolve({ op: "reply", id, errno: DISCONNECTED_ERRNO })
  }
  await state.listener.close()
  const inFlight: Promise<unknown>[] = [initialDisposal].concat(
    Array.from(state.recvLoops),
    [state.pumpChain, state.sendChain],
    Array.from(state.pendingDisposals),
  )
  await collectSettledErrors(state, inFlight)
  const lateDisposal = disposeActiveBinding(state, true)
  await collectSettledErrors(state, [lateDisposal].concat(Array.from(state.pendingDisposals)))
  flushRemainingTeardownRevocations(state)
  if (state.fatalError === null) return
  const err = state.fatalError
  state.fatalError = null
  throw err
}

export function startWinkWaylandCompositor(
  listener: RuntimeLocalListener,
  displaySurface: DisplaySurface,
  waitGpuClient: () => Promise<DisplayGpuClient>,
  options: WinkWaylandCompositorOptions = {},
): WinkWaylandCompositor {
  const state: CompositorState = {
    listener,
    displaySurface,
    waitGpuClient,
    failBindAttempt: options.failBindAttempt ?? 0,
    autoFrameCallbacks: options.autoFrameCallbacks ?? false,
    bindAttempts: 0,
    pongCount: 0,
    reqId: 1,
    activeClient: NO_ACTIVE_CLIENT,
    recvBuf: new Uint8Array(0),
    objects: new Map<number, ObjKind>([[WL.DISPLAY_ID, OBJ_KIND.DISPLAY]]),
    buffers: new Map<number, RedeemedBuffer>(),
    peakBuffers: 0,
    wmBaseId: 0,
    xdgSurfaceId: 0,
    xdgToplevelId: 0,
    gpuSurfaceId: 0,
    activeBinding: null,
    activeGpuClient: null,
    closeSent: false,
    closeWithNextFrame: false,
    closing: false,
    fatalError: null,
    pendingBufferId: 0,
    pendingFrameCallbacks: [],
    committedFrameCallbacks: [],
    frameCallbackRafIds: new Set<number>(),
    pendingSendChunks: [],
    sendFlushScheduled: false,
    initialConfigured: false,
    nextSerial: 1,
    nextResizeGen: 1,
    pendingResizeSerial: 0,
    frameCount: 0,
    frameWaiters: new Map<number, FrameWaiter>(),
    bindWaiters: new Map<number, CountWaiter>(),
    pongWaiters: new Map<number, CountWaiter>(),
    publishedFrames: new Map<number, FrameSize>(),
    pendingReplies: new Map<number, (ev: SocketReply) => void>(),
    pendingDisposals: new Set<Promise<void>>(),
    pendingTeardownRevocations: [],
    recvLoops: new Set<Promise<void>>(),
    pumpChain: Promise.resolve(),
    sendChain: Promise.resolve(),
  }

  listener.port.onmessage = ({ data }: MessageEvent<LocalSocketEvent>) => {
    if (data.op === "accepted") {
      state.activeClient = data.client
      startRecvLoop(state, data.client)
      return
    }
    const resolve = state.pendingReplies.get(data.id)
    if (!resolve) return
    state.pendingReplies.delete(data.id)
    resolve(data)
  }

  return {
    sendPing(): void {
      if (state.wmBaseId === 0) return
      const serial = state.nextSerial++
      sendBytes(state, encodeMessage(state.wmBaseId, WL.XDG_WM_BASE_EVENT_PING, u32Words([serial])))
    },
    sendResize(width: number, height: number): void {
      sendConfigure(state, width, height, true)
    },
    flushFrameCallbacks(): void {
      const callbacks = state.committedFrameCallbacks.splice(0)
      sendFrameCallbackDone(state, callbacks)
    },
    revokeBinding(reason: WaylandRevokeReason): Promise<void> {
      return revokeBinding(state, reason)
    },
    getBindAttempts(): number {
      return state.bindAttempts
    },
    getPeakBuffers(): number {
      return state.peakBuffers
    },
    waitForBindAttempt(attempt: number): Promise<void> {
      if (state.fatalError !== null) return Promise.reject(state.fatalError)
      if (state.bindAttempts >= attempt) return Promise.resolve()
      return new Promise((resolve, reject) => {
        state.bindWaiters.set(attempt, { resolve, reject })
      })
    },
    waitForPong(count: number): Promise<void> {
      if (state.fatalError !== null) return Promise.reject(state.fatalError)
      if (state.pongCount >= count) return Promise.resolve()
      return new Promise((resolve, reject) => {
        state.pongWaiters.set(count, { resolve, reject })
      })
    },
    sendClose(): void {
      sendCloseEvent(state)
    },
    sendCloseWithNextFrame(): void {
      state.closeWithNextFrame = true
    },
    waitForFrame(frameNumber: number): Promise<FrameSize> {
      if (state.fatalError !== null) return Promise.reject(state.fatalError)
      const existing = state.publishedFrames.get(frameNumber)
      if (existing) return Promise.resolve(existing)
      return new Promise((resolve, reject) => {
        state.frameWaiters.set(frameNumber, { resolve, reject })
      })
    },
    close(): Promise<void> {
      return closeCompositor(state)
    },
  }
}
