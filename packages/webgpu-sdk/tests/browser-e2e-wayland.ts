import type {
  DisplayGpuBinding,
  DisplayGpuClient,
  DisplaySurface,
  LocalSocketEvent,
  LocalSocketRequest,
  RuntimeLocalListener,
} from "@waffle-os/runtime"
import { liveClientErrors, type DeferredRevocation } from "./client-end.ts"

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
  XDG_SURFACE_GET_TOPLEVEL: 1,
  XDG_SURFACE_ACK_CONFIGURE: 4,
  XDG_SURFACE_EVENT_CONFIGURE: 0,
  XDG_TOPLEVEL_EVENT_CONFIGURE: 0,
  XDG_TOPLEVEL_EVENT_CLOSE: 1,
  SURFACE_ATTACH: 1,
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
  REVOKE_RESIZED: 2,
} as const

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

const WL_HEADER_BYTES = 8
const WL_RECV_CHUNK_BYTES = 16384
const WL_COMPOSITOR_VER = 4
const WL_SINGLE_VER = 1
const WASI_ECONNRESET = 15
const SOCKET = { SEND: "send", RECEIVE: "receive", ACCEPTED: "accepted", REPLY: "reply" } as const
type Reply = Extract<LocalSocketEvent, { op: typeof SOCKET.REPLY }>
type Request =
  | Omit<Extract<LocalSocketRequest, { op: typeof SOCKET.SEND }>, "id">
  | Omit<Extract<LocalSocketRequest, { op: typeof SOCKET.RECEIVE }>, "id">
const BINDING_UNAVAILABLE_ERR = "GPU binding or frame unavailable"
const BINDING_REVOKED_ERR = "GPU binding revoked"

export interface FrameSize {
  readonly width: number
  readonly height: number
}

interface SizeWaiter {
  readonly resolve: (info: FrameSize) => void
  readonly reject: (error: unknown) => void
}

interface RedeemedBuffer {
  readonly bufferId: number
  readonly ticket: number
  readonly width: number
  readonly height: number
  readonly binding: DisplayGpuBinding
}

interface WindowSlot {
  readonly index: number
  readonly displaySurface: DisplaySurface
  wlSurfaceId: number
  xdgSurfaceId: number
  xdgToplevelId: number
  gpuSurfaceId: number
  activeBinding: DisplayGpuBinding | null
  activeClient: DisplayGpuClient | null
  closeSent: boolean
  pendingBufferId: number
  heldBuffer: RedeemedBuffer | null
  holdCommits: boolean
  initialConfigured: boolean
  pendingResizeSerial: number
  frameCount: number
  heldCount: number
  readonly publishedFrames: Map<number, FrameSize>
  readonly frameWaiters: Map<number, SizeWaiter>
  readonly heldFrames: Map<number, FrameSize>
  readonly heldWaiters: Map<number, SizeWaiter>
}

function createWindowSlot(index: number, displaySurface: DisplaySurface): WindowSlot {
  return {
    index,
    displaySurface,
    wlSurfaceId: 0,
    xdgSurfaceId: 0,
    xdgToplevelId: 0,
    gpuSurfaceId: 0,
    activeBinding: null,
    activeClient: null,
    closeSent: false,
    pendingBufferId: 0,
    heldBuffer: null,
    holdCommits: false,
    initialConfigured: false,
    pendingResizeSerial: 0,
    frameCount: 0,
    heldCount: 0,
    publishedFrames: new Map(),
    frameWaiters: new Map(),
    heldFrames: new Map(),
    heldWaiters: new Map(),
  }
}

function encodeMessage(objectId: number, opcode: number, payload: Uint8Array): Uint8Array {
  const total = WL_HEADER_BYTES + payload.byteLength
  const out = new Uint8Array(total)
  const dv = new DataView(out.buffer)
  dv.setUint32(0, objectId, true)
  dv.setUint32(4, ((total << 16) | (opcode & 0xffff)) >>> 0, true)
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

function recordIndexedSize(
  map: Map<number, FrameSize>,
  waiters: Map<number, SizeWaiter>,
  seq: number,
  info: FrameSize,
): void {
  map.set(seq, info)
  const waiter = waiters.get(seq)
  if (!waiter) return
  waiters.delete(seq)
  waiter.resolve(info)
}

function waitIndexedSize(
  map: Map<number, FrameSize>,
  waiters: Map<number, SizeWaiter>,
  seq: number,
  fatalError: unknown,
): Promise<FrameSize> {
  if (fatalError !== null) return Promise.reject(fatalError)
  const existing = map.get(seq)
  if (existing) return Promise.resolve(existing)
  return new Promise((resolve, reject) => {
    waiters.set(seq, { resolve, reject })
  })
}

function rejectAllWaiters(waiters: Map<number, SizeWaiter>, error: unknown): void {
  for (const [seq, waiter] of waiters) {
    waiters.delete(seq)
    waiter.reject(error)
  }
}

function isTeardownBindingError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  return error.message === BINDING_UNAVAILABLE_ERR || error.message === BINDING_REVOKED_ERR
}

export interface MiniWaylandCompositor {
  setHold(winIndex: number, hold: boolean): void
  sendResize(width: number, height: number, winIndex?: number): void
  sendClose(winIndex?: number): void
  waitForFrame(frameNumber: number, winIndex?: number): Promise<FrameSize>
  waitForHeld(heldNumber: number, winIndex?: number): Promise<FrameSize>
  releaseHeld(winIndex?: number): Promise<FrameSize>
  getPublishedFrameCount(winIndex?: number): number
  close(): Promise<void>
}

export function startMiniWaylandCompositor(
  listener: RuntimeLocalListener,
  displaySurface: DisplaySurface | readonly DisplaySurface[],
  waitGpuClient: () => Promise<DisplayGpuClient>,
  clientEndWaitMs?: number,
): MiniWaylandCompositor {
  const surfaces: readonly DisplaySurface[] = Array.isArray(displaySurface)
    ? displaySurface
    : [displaySurface]
  const windows: WindowSlot[] = surfaces.map((surf, idx) => createWindowSlot(idx, surf))
  const wlSurfaceToWin = new Map<number, WindowSlot>()
  const xdgSurfaceToWin = new Map<number, WindowSlot>()
  const gpuSurfaceToWin = new Map<number, WindowSlot>()
  const objects = new Map<number, ObjKind>([[WL.DISPLAY_ID, OBJ_KIND.DISPLAY]])
  const buffers = new Map<number, RedeemedBuffer>()

  let reqId = 1
  let activeClient = -1
  let recvBuf: Uint8Array = new Uint8Array(0)
  let assignedWindows = 0
  let nextSerial = 1
  let nextResizeGen = 1
  let closing = false
  let fatalError: unknown = null
  const pendingReplies = new Map<number, (ev: Reply) => void>()
  const pendingDisposals = new Set<Promise<void>>()
  const pendingTeardownRevocations: DeferredRevocation[] = []
  const recvLoops = new Set<Promise<void>>()
  let pumpChain = Promise.resolve()
  let sendChain = Promise.resolve()

  const recordFatalError = (error: unknown): void => {
    if (fatalError === null) fatalError = error
    for (const slot of windows) {
      rejectAllWaiters(slot.frameWaiters, error)
      rejectAllWaiters(slot.heldWaiters, error)
    }
  }

  const flushLiveClientRevocations = (client: DisplayGpuClient): void => {
    let liveFailure: unknown = null
    for (let i = pendingTeardownRevocations.length - 1; i >= 0; i -= 1) {
      const entry = pendingTeardownRevocations[i]!
      if (entry.client !== client && entry.client.signal !== client.signal) continue
      pendingTeardownRevocations.splice(i, 1)
      if (!entry.client.signal.aborted) {
        recordFatalError(entry.error)
        if (liveFailure === null) liveFailure = entry.error
      }
    }
    if (liveFailure !== null) throw liveFailure
  }

  const disposeSlotBinding = (slot: WindowSlot, allowTeardownRevoke: boolean): Promise<void> => {
    const old = slot.activeBinding
    const client = slot.activeClient
    if (!old) return Promise.resolve()
    slot.activeBinding = null
    slot.activeClient = null
    const task = old
      .dispose()
      .catch((error: unknown) => {
        if (!allowTeardownRevoke || !client || !isTeardownBindingError(error)) {
          throw error
        }
        if (client.signal.aborted) return
        pendingTeardownRevocations.push({ client, error })
      })
      .finally(() => {
        pendingDisposals.delete(task)
      })
    pendingDisposals.add(task)
    return task
  }

  const isExpectedDisconnect = (): boolean => {
    let anyCloseSent = false
    for (const slot of windows) {
      if (slot.closeSent) anyCloseSent = true
      if (slot.gpuSurfaceId !== 0 && !slot.closeSent) return false
    }
    return anyCloseSent
  }

  const getWindow = (winIndex: number): WindowSlot => {
    const slot = windows[winIndex]
    if (!slot) throw new Error(`Invalid Wayland window index ${winIndex}`)
    return slot
  }

  const rpc = (payload: Request): Promise<Reply> => {
    const id = reqId++
    return new Promise((resolve) => {
      pendingReplies.set(id, resolve)
      listener.port.postMessage({ ...payload, id })
    })
  }

  const sendBytes = (bytes: Uint8Array): void => {
    const client = activeClient
    if (client < 0 || closing) return
    sendChain = sendChain
      .then(async () => {
        if (activeClient !== client || closing) return
        await rpc({ op: SOCKET.SEND, client, data: bytes })
      })
      .catch((error: unknown) => {
        if (!closing) recordFatalError(error)
      })
  }

  const sendConfigure = (
    slot: WindowSlot,
    width: number,
    height: number,
    isResize: boolean,
  ): void => {
    if (slot.xdgToplevelId === 0 || slot.xdgSurfaceId === 0) return
    const serial = nextSerial++
    if (isResize) slot.pendingResizeSerial = serial
    sendBytes(
      encodeMessage(
        slot.xdgToplevelId,
        WL.XDG_TOPLEVEL_EVENT_CONFIGURE,
        u32Words([width, height, 0]),
      ),
    )
    sendBytes(encodeMessage(slot.xdgSurfaceId, WL.XDG_SURFACE_EVENT_CONFIGURE, u32Words([serial])))
  }

  const publishBuffer = async (slot: WindowSlot, buf: RedeemedBuffer): Promise<FrameSize> => {
    if (slot.activeClient) flushLiveClientRevocations(slot.activeClient)
    await buf.binding.commit(buf.ticket)
    sendBytes(encodeMessage(buf.bufferId, WL.BUFFER_EVENT_RELEASE, new Uint8Array(0)))
    slot.frameCount += 1
    const info: FrameSize = { width: buf.width, height: buf.height }
    recordIndexedSize(slot.publishedFrames, slot.frameWaiters, slot.frameCount, info)
    return info
  }

  const handleDisplayReq = (opcode: number, dv: DataView): void => {
    if (opcode === WL.DISPLAY_SYNC) {
      const cbId = dv.getUint32(8, true)
      sendBytes(encodeMessage(cbId, WL.CALLBACK_EVENT_DONE, u32Words([0])))
      sendBytes(encodeMessage(WL.DISPLAY_ID, WL.DISPLAY_EVENT_DELETE_ID, u32Words([cbId])))
      return
    }
    if (opcode !== WL.DISPLAY_GET_REGISTRY) return
    const regId = dv.getUint32(8, true)
    objects.set(regId, OBJ_KIND.REGISTRY)
    sendBytes(
      encodeRegistryGlobal(regId, WL.GLOBAL_COMPOSITOR, WL_IFACE.COMPOSITOR, WL_COMPOSITOR_VER),
    )
    sendBytes(
      encodeRegistryGlobal(regId, WL.GLOBAL_XDG_WM_BASE, WL_IFACE.XDG_WM_BASE, WL_SINGLE_VER),
    )
    sendBytes(
      encodeRegistryGlobal(regId, WL.GLOBAL_WEBGPU_MANAGER, WL_IFACE.WEBGPU_MANAGER, WL_SINGLE_VER),
    )
  }

  const handleRegistryBind = (dv: DataView, u8: Uint8Array): void => {
    const { text, next } = readWlString(dv, u8, 12)
    const newId = dv.getUint32(next + 4, true)
    if (text === WL_IFACE.COMPOSITOR) {
      objects.set(newId, OBJ_KIND.COMPOSITOR)
      return
    }
    if (text === WL_IFACE.XDG_WM_BASE) {
      objects.set(newId, OBJ_KIND.XDG_WM_BASE)
      return
    }
    if (text === WL_IFACE.WEBGPU_MANAGER) {
      objects.set(newId, OBJ_KIND.GPU_MANAGER)
    }
  }

  const handleGpuGetSurface = async (newId: number, wlSurfId: number): Promise<void> => {
    const slot = wlSurfaceToWin.get(wlSurfId)
    if (!slot) return
    objects.set(newId, OBJ_KIND.GPU_SURFACE)
    slot.gpuSurfaceId = newId
    gpuSurfaceToWin.set(newId, slot)
    slot.heldBuffer = null
    await disposeSlotBinding(slot, false)
    const gpuClient = await waitGpuClient()
    flushLiveClientRevocations(gpuClient)
    const binding = await gpuClient.bind(slot.displaySurface, nextResizeGen++)
    slot.activeBinding = binding
    slot.activeClient = gpuClient
    sendBytes(
      encodeMessage(
        newId,
        WL.GPU_SURF_EVENT_BOUND,
        u32Words([binding.id, binding.resizeGeneration]),
      ),
    )
  }

  const handleSurfaceCommit = async (slot: WindowSlot): Promise<void> => {
    if (!slot.initialConfigured) {
      slot.initialConfigured = true
      sendConfigure(slot, 0, 0, false)
      return
    }
    if (slot.pendingBufferId === 0) return
    const buf = buffers.get(slot.pendingBufferId)
    slot.pendingBufferId = 0
    if (!buf) return
    if (slot.holdCommits) {
      slot.heldBuffer = buf
      slot.heldCount += 1
      const info: FrameSize = { width: buf.width, height: buf.height }
      recordIndexedSize(slot.heldFrames, slot.heldWaiters, slot.heldCount, info)
      return
    }
    await publishBuffer(slot, buf)
  }

  const handleAckConfigure = async (slot: WindowSlot, serial: number): Promise<void> => {
    if (slot.pendingResizeSerial === 0 || serial !== slot.pendingResizeSerial) return
    slot.pendingResizeSerial = 0
    slot.heldBuffer = null
    if (slot.gpuSurfaceId !== 0) {
      sendBytes(
        encodeMessage(slot.gpuSurfaceId, WL.GPU_SURF_EVENT_REVOKED, u32Words([WL.REVOKE_RESIZED])),
      )
    }
    await disposeSlotBinding(slot, false)
  }

  const handleXdgSurfaceReq = async (
    objectId: number,
    opcode: number,
    dv: DataView,
  ): Promise<void> => {
    const slot = xdgSurfaceToWin.get(objectId)
    if (!slot) return
    if (opcode === WL.XDG_SURFACE_GET_TOPLEVEL) {
      slot.xdgToplevelId = dv.getUint32(8, true)
      objects.set(slot.xdgToplevelId, OBJ_KIND.XDG_TOPLEVEL)
      return
    }
    if (opcode === WL.XDG_SURFACE_ACK_CONFIGURE) {
      await handleAckConfigure(slot, dv.getUint32(8, true))
    }
  }

  const handleWlSurfaceReq = async (
    objectId: number,
    opcode: number,
    dv: DataView,
  ): Promise<void> => {
    const slot = wlSurfaceToWin.get(objectId)
    if (!slot) return
    if (opcode === WL.SURFACE_ATTACH) {
      slot.pendingBufferId = dv.getUint32(8, true)
      return
    }
    if (opcode === WL.SURFACE_COMMIT) {
      await handleSurfaceCommit(slot)
    }
  }

  const handleGpuSurfaceReq = async (
    objectId: number,
    opcode: number,
    dv: DataView,
  ): Promise<void> => {
    const slot = gpuSurfaceToWin.get(objectId)
    if (opcode === WL.GPU_SURF_DESTROY) {
      objects.delete(objectId)
      gpuSurfaceToWin.delete(objectId)
      if (slot && slot.gpuSurfaceId === objectId) {
        slot.gpuSurfaceId = 0
        slot.heldBuffer = null
      }
      if (slot) {
        /* Guest surface destroy can race runtime_gpu.close() on process teardown. */
        await disposeSlotBinding(slot, true)
      }
      sendBytes(encodeMessage(WL.DISPLAY_ID, WL.DISPLAY_EVENT_DELETE_ID, u32Words([objectId])))
      return
    }
    if (!slot?.activeBinding) return
    if (opcode === WL.GPU_SURF_REDEEM_TICKET) {
      const bufferId = dv.getUint32(8, true)
      const ticket = dv.getUint32(12, true)
      const width = dv.getUint32(20, true)
      const height = dv.getUint32(24, true)
      objects.set(bufferId, OBJ_KIND.WL_BUFFER)
      buffers.set(bufferId, { bufferId, ticket, width, height, binding: slot.activeBinding })
      return
    }
    if (opcode === WL.GPU_SURF_ABANDON_TICKET) {
      await slot.activeBinding.abandon(dv.getUint32(8, true))
    }
  }

  const dispatchMessage = async (
    objectId: number,
    opcode: number,
    msgBytes: Uint8Array,
  ): Promise<void> => {
    const dv = new DataView(msgBytes.buffer, msgBytes.byteOffset, msgBytes.byteLength)
    const kind = objects.get(objectId)
    if (kind === OBJ_KIND.DISPLAY) {
      handleDisplayReq(opcode, dv)
      return
    }
    if (kind === OBJ_KIND.REGISTRY && opcode === WL.REGISTRY_BIND) {
      handleRegistryBind(dv, msgBytes)
      return
    }
    if (kind === OBJ_KIND.COMPOSITOR && opcode === WL.COMPOSITOR_CREATE_SURFACE) {
      const newId = dv.getUint32(8, true)
      objects.set(newId, OBJ_KIND.WL_SURFACE)
      const slot = windows[assignedWindows]
      if (slot) {
        assignedWindows += 1
        slot.wlSurfaceId = newId
        wlSurfaceToWin.set(newId, slot)
      }
      return
    }
    if (kind === OBJ_KIND.XDG_WM_BASE && opcode === WL.XDG_WM_BASE_GET_SURFACE) {
      const newId = dv.getUint32(8, true)
      const wlSurfId = dv.getUint32(12, true)
      objects.set(newId, OBJ_KIND.XDG_SURFACE)
      const slot = wlSurfaceToWin.get(wlSurfId)
      if (slot) {
        slot.xdgSurfaceId = newId
        xdgSurfaceToWin.set(newId, slot)
      }
      return
    }
    if (kind === OBJ_KIND.XDG_SURFACE) {
      await handleXdgSurfaceReq(objectId, opcode, dv)
      return
    }
    if (kind === OBJ_KIND.WL_SURFACE) {
      await handleWlSurfaceReq(objectId, opcode, dv)
      return
    }
    if (kind === OBJ_KIND.GPU_MANAGER) {
      if (opcode === WL.GPU_MGR_GET_SURFACE) {
        await handleGpuGetSurface(dv.getUint32(8, true), dv.getUint32(12, true))
        return
      }
      if (opcode === WL.GPU_MGR_DESTROY) {
        objects.delete(objectId)
        sendBytes(encodeMessage(WL.DISPLAY_ID, WL.DISPLAY_EVENT_DELETE_ID, u32Words([objectId])))
      }
      return
    }
    if (kind === OBJ_KIND.GPU_SURFACE) {
      await handleGpuSurfaceReq(objectId, opcode, dv)
      return
    }
    if (kind === OBJ_KIND.WL_BUFFER && opcode === WL.BUFFER_DESTROY) {
      buffers.delete(objectId)
      objects.delete(objectId)
      sendBytes(encodeMessage(WL.DISPLAY_ID, WL.DISPLAY_EVENT_DELETE_ID, u32Words([objectId])))
    }
  }

  const consumeRecvBuffer = async (): Promise<void> => {
    while (recvBuf.byteLength >= WL_HEADER_BYTES) {
      const dv = new DataView(recvBuf.buffer, recvBuf.byteOffset, recvBuf.byteLength)
      const objectId = dv.getUint32(0, true)
      const sizeOp = dv.getUint32(4, true)
      const size = sizeOp >>> 16
      const opcode = sizeOp & 0xffff
      if (size < WL_HEADER_BYTES || recvBuf.byteLength < size) break
      const msg = recvBuf.slice(0, size)
      recvBuf = recvBuf.slice(size)
      await dispatchMessage(objectId, opcode, msg)
    }
  }

  const appendRecvBytes = (chunk: Uint8Array): void => {
    const combined = new Uint8Array(recvBuf.byteLength + chunk.byteLength)
    combined.set(recvBuf, 0)
    combined.set(chunk, recvBuf.byteLength)
    recvBuf = combined
  }

  const runRecvLoop = async (client: number): Promise<void> => {
    while (activeClient === client && !closing) {
      const reply = await rpc({
        op: SOCKET.RECEIVE,
        client,
        length: WL_RECV_CHUNK_BYTES,
        capacity: 0,
      })
      if (closing) break
      if (reply.errno === WASI_ECONNRESET && isExpectedDisconnect()) break
      if (reply.errno !== 0) {
        throw new Error(`Wayland socket receive failed with errno ${reply.errno}`)
      }
      if (!reply.data || reply.data.byteLength === 0) break
      appendRecvBytes(reply.data)
      pumpChain = pumpChain.then(() => consumeRecvBuffer())
      await pumpChain
    }
  }

  const startRecvLoop = (client: number): void => {
    const loop = runRecvLoop(client)
      .catch((error: unknown) => {
        recordFatalError(error)
      })
      .finally(() => {
        recvLoops.delete(loop)
      })
    recvLoops.add(loop)
  }

  const collectSettledErrors = async (tasks: readonly Promise<unknown>[]): Promise<void> => {
    const results = await Promise.allSettled(tasks)
    for (const res of results) {
      if (res.status === "rejected") {
        recordFatalError(res.reason)
      }
    }
  }

  listener.port.onmessage = ({ data }: MessageEvent<LocalSocketEvent>) => {
    if (data.op === SOCKET.ACCEPTED) {
      activeClient = data.client
      startRecvLoop(data.client)
      return
    }
    const resolve = pendingReplies.get(data.id)
    if (!resolve) return
    pendingReplies.delete(data.id)
    resolve(data)
  }

  return {
    setHold(winIndex: number, hold: boolean): void {
      getWindow(winIndex).holdCommits = hold
    },
    sendResize(width: number, height: number, winIndex = 0): void {
      sendConfigure(getWindow(winIndex), width, height, true)
    },
    sendClose(winIndex = 0): void {
      const slot = getWindow(winIndex)
      if (slot.xdgToplevelId === 0) return
      const client = activeClient
      if (client < 0) return
      const bytes = encodeMessage(
        slot.xdgToplevelId,
        WL.XDG_TOPLEVEL_EVENT_CLOSE,
        new Uint8Array(0),
      )
      sendChain = sendChain.then(async () => {
        if (activeClient !== client) return
        const reply = await rpc({ op: SOCKET.SEND, client, data: bytes })
        if (reply.errno === 0) slot.closeSent = true
      })
    },
    waitForFrame(frameNumber: number, winIndex = 0): Promise<FrameSize> {
      const slot = getWindow(winIndex)
      return waitIndexedSize(slot.publishedFrames, slot.frameWaiters, frameNumber, fatalError)
    },
    waitForHeld(heldNumber: number, winIndex = 0): Promise<FrameSize> {
      const slot = getWindow(winIndex)
      return waitIndexedSize(slot.heldFrames, slot.heldWaiters, heldNumber, fatalError)
    },
    async releaseHeld(winIndex = 0): Promise<FrameSize> {
      const slot = getWindow(winIndex)
      const held = slot.heldBuffer
      if (!held) throw new Error(`Window ${winIndex} has no held buffer to release`)
      slot.heldBuffer = null
      return await publishBuffer(slot, held)
    },
    getPublishedFrameCount(winIndex = 0): number {
      return getWindow(winIndex).frameCount
    },
    async close(): Promise<void> {
      const initialDisposals: Promise<void>[] = []
      for (const slot of windows) {
        slot.heldBuffer = null
        initialDisposals.push(disposeSlotBinding(slot, true))
      }
      closing = true
      activeClient = -1
      for (const [id, resolve] of pendingReplies) {
        pendingReplies.delete(id)
        resolve({ op: SOCKET.REPLY, id, errno: -1 })
      }
      await listener.close().finally(() => listener.port.close())
      const inFlight: Promise<unknown>[] = initialDisposals.concat(
        Array.from(recvLoops),
        [pumpChain, sendChain],
        Array.from(pendingDisposals),
      )
      await collectSettledErrors(inFlight)
      const lateDisposals: Promise<void>[] = []
      for (const slot of windows) {
        slot.heldBuffer = null
        lateDisposals.push(disposeSlotBinding(slot, true))
      }
      await collectSettledErrors(lateDisposals.concat(Array.from(pendingDisposals)))
      const revocations = pendingTeardownRevocations.splice(0)
      const errors = await liveClientErrors(revocations, clientEndWaitMs)
      for (const error of errors) recordFatalError(error)
      if (fatalError !== null) {
        const err = fatalError
        fatalError = null
        throw err
      }
    },
  }
}
