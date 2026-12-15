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

interface RedeemedBuffer {
  readonly bufferId: number
  readonly ticket: number
  readonly width: number
  readonly height: number
  readonly binding: DisplayGpuBinding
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

function isTeardownBindingError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  return error.message === BINDING_UNAVAILABLE_ERR || error.message === BINDING_REVOKED_ERR
}

export interface WinkWaylandCompositor {
  sendPing(): void
  sendResize(width: number, height: number): void
  sendClose(): void
  waitForFrame(frameNumber: number): Promise<FrameSize>
  close(): Promise<void>
}

export function startWinkWaylandCompositor(
  listener: RuntimeLocalListener,
  displaySurface: DisplaySurface,
  waitGpuClient: () => Promise<DisplayGpuClient>,
): WinkWaylandCompositor {
  let reqId = 1
  let activeClient = -1
  let recvBuf: Uint8Array = new Uint8Array(0)
  const objects = new Map<number, ObjKind>([[WL.DISPLAY_ID, OBJ_KIND.DISPLAY]])
  const buffers = new Map<number, RedeemedBuffer>()
  let wmBaseId = 0
  let xdgSurfaceId = 0
  let xdgToplevelId = 0
  let gpuSurfaceId = 0
  let activeBinding: DisplayGpuBinding | null = null
  let activeGpuClient: DisplayGpuClient | null = null
  let closeSent = false
  let closing = false
  let fatalError: unknown = null
  let pendingBufferId = 0
  let initialConfigured = false
  let nextSerial = 1
  let nextResizeGen = 1
  let pendingResizeSerial = 0
  let frameCount = 0
  const frameWaiters = new Map<number, FrameWaiter>()
  const publishedFrames = new Map<number, FrameSize>()
  const pendingReplies = new Map<number, (ev: Extract<LocalSocketEvent, { op: "reply" }>) => void>()
  const pendingDisposals = new Set<Promise<void>>()
  const pendingTeardownRevocations: Array<{
    readonly client: DisplayGpuClient
    readonly error: unknown
  }> = []
  const recvLoops = new Set<Promise<void>>()
  let pumpChain = Promise.resolve()
  let sendChain = Promise.resolve()

  const recordFatalError = (error: unknown): void => {
    if (fatalError === null) fatalError = error
    for (const [seq, waiter] of frameWaiters) {
      frameWaiters.delete(seq)
      waiter.reject(error)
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

  const disposeActiveBinding = (allowTeardownRevoke: boolean): Promise<void> => {
    const old = activeBinding
    const client = activeGpuClient
    if (!old) return Promise.resolve()
    activeBinding = null
    activeGpuClient = null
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

  const isExpectedDisconnect = (): boolean => closeSent

  const rpc = (
    payload: Record<string, unknown>,
  ): Promise<Extract<LocalSocketEvent, { op: "reply" }>> => {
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
        const reply = await rpc({ op: "send", client, data: bytes })
        if (reply.errno !== 0 && !closing && !isExpectedDisconnect()) {
          throw new Error(`Wayland socket send failed with errno ${reply.errno}`)
        }
      })
      .catch((error: unknown) => {
        if (!closing) recordFatalError(error)
      })
  }

  const sendConfigure = (width: number, height: number, isResize: boolean): void => {
    if (xdgToplevelId === 0 || xdgSurfaceId === 0) return
    const serial = nextSerial++
    if (isResize) pendingResizeSerial = serial
    sendBytes(
      encodeMessage(xdgToplevelId, WL.XDG_TOPLEVEL_EVENT_CONFIGURE, u32Words([width, height, 0])),
    )
    sendBytes(encodeMessage(xdgSurfaceId, WL.XDG_SURFACE_EVENT_CONFIGURE, u32Words([serial])))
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
      wmBaseId = newId
      objects.set(newId, OBJ_KIND.XDG_WM_BASE)
      return
    }
    if (text === WL_IFACE.WEBGPU_MANAGER) {
      objects.set(newId, OBJ_KIND.GPU_MANAGER)
    }
  }

  const handleGpuGetSurface = async (newId: number): Promise<void> => {
    objects.set(newId, OBJ_KIND.GPU_SURFACE)
    gpuSurfaceId = newId
    await disposeActiveBinding(false)
    const gpuClient = await waitGpuClient()
    flushLiveClientRevocations(gpuClient)
    const binding = await gpuClient.bind(displaySurface, nextResizeGen++)
    activeBinding = binding
    activeGpuClient = gpuClient
    sendBytes(
      encodeMessage(
        newId,
        WL.GPU_SURF_EVENT_BOUND,
        u32Words([binding.id, binding.resizeGeneration]),
      ),
    )
  }

  const handleSurfaceCommit = async (): Promise<void> => {
    if (!initialConfigured) {
      initialConfigured = true
      sendConfigure(0, 0, false)
      return
    }
    if (pendingBufferId === 0) return
    const buf = buffers.get(pendingBufferId)
    pendingBufferId = 0
    if (!buf) return
    if (activeGpuClient) flushLiveClientRevocations(activeGpuClient)
    await buf.binding.commit(buf.ticket)
    sendBytes(encodeMessage(buf.bufferId, WL.BUFFER_EVENT_RELEASE, new Uint8Array(0)))
    frameCount += 1
    const info: FrameSize = { width: buf.width, height: buf.height }
    publishedFrames.set(frameCount, info)
    const waiter = frameWaiters.get(frameCount)
    if (!waiter) return
    frameWaiters.delete(frameCount)
    waiter.resolve(info)
  }

  const handleAckConfigure = async (serial: number): Promise<void> => {
    if (pendingResizeSerial === 0 || serial !== pendingResizeSerial) return
    pendingResizeSerial = 0
    if (gpuSurfaceId !== 0) {
      sendBytes(
        encodeMessage(gpuSurfaceId, WL.GPU_SURF_EVENT_REVOKED, u32Words([WL.REVOKE_RESIZED])),
      )
    }
    await disposeActiveBinding(false)
  }

  const handleXdgSurfaceReq = async (opcode: number, dv: DataView): Promise<void> => {
    if (opcode === WL.XDG_SURFACE_GET_TOPLEVEL) {
      xdgToplevelId = dv.getUint32(8, true)
      objects.set(xdgToplevelId, OBJ_KIND.XDG_TOPLEVEL)
      return
    }
    if (opcode === WL.XDG_SURFACE_ACK_CONFIGURE) {
      await handleAckConfigure(dv.getUint32(8, true))
    }
  }

  const handleWlSurfaceReq = async (opcode: number, dv: DataView): Promise<void> => {
    if (opcode === WL.SURFACE_ATTACH) {
      pendingBufferId = dv.getUint32(8, true)
      return
    }
    if (opcode === WL.SURFACE_COMMIT) {
      await handleSurfaceCommit()
    }
  }

  const handleGpuSurfaceReq = async (
    objectId: number,
    opcode: number,
    dv: DataView,
  ): Promise<void> => {
    if (opcode === WL.GPU_SURF_DESTROY) {
      objects.delete(objectId)
      if (gpuSurfaceId === objectId) gpuSurfaceId = 0
      /* Guest surface destroy can race runtime_gpu.close() during clean process teardown. */
      await disposeActiveBinding(true)
      sendBytes(encodeMessage(WL.DISPLAY_ID, WL.DISPLAY_EVENT_DELETE_ID, u32Words([objectId])))
      return
    }
    if (!activeBinding) return
    if (opcode === WL.GPU_SURF_REDEEM_TICKET) {
      const bufferId = dv.getUint32(8, true)
      const ticket = dv.getUint32(12, true)
      const width = dv.getUint32(20, true)
      const height = dv.getUint32(24, true)
      objects.set(bufferId, OBJ_KIND.WL_BUFFER)
      buffers.set(bufferId, { bufferId, ticket, width, height, binding: activeBinding })
      return
    }
    if (opcode === WL.GPU_SURF_ABANDON_TICKET) {
      await activeBinding.abandon(dv.getUint32(8, true))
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
      objects.set(dv.getUint32(8, true), OBJ_KIND.WL_SURFACE)
      return
    }
    if (kind === OBJ_KIND.XDG_WM_BASE && opcode === WL.XDG_WM_BASE_GET_SURFACE) {
      xdgSurfaceId = dv.getUint32(8, true)
      objects.set(xdgSurfaceId, OBJ_KIND.XDG_SURFACE)
      return
    }
    if (kind === OBJ_KIND.XDG_SURFACE) {
      await handleXdgSurfaceReq(opcode, dv)
      return
    }
    if (kind === OBJ_KIND.WL_SURFACE) {
      await handleWlSurfaceReq(opcode, dv)
      return
    }
    if (kind === OBJ_KIND.GPU_MANAGER) {
      if (opcode === WL.GPU_MGR_GET_SURFACE) {
        await handleGpuGetSurface(dv.getUint32(8, true))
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
        op: "receive",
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
    if (data.op === "accepted") {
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
    sendPing(): void {
      if (wmBaseId === 0) return
      const serial = nextSerial++
      sendBytes(encodeMessage(wmBaseId, WL.XDG_WM_BASE_EVENT_PING, u32Words([serial])))
    },
    sendResize(width: number, height: number): void {
      sendConfigure(width, height, true)
    },
    sendClose(): void {
      if (xdgToplevelId === 0) return
      const client = activeClient
      if (client < 0 || closing) return
      const bytes = encodeMessage(xdgToplevelId, WL.XDG_TOPLEVEL_EVENT_CLOSE, new Uint8Array(0))
      sendChain = sendChain
        .then(async () => {
          if (activeClient !== client || closing) return
          const reply = await rpc({ op: "send", client, data: bytes })
          if (reply.errno === 0) {
            closeSent = true
            return
          }
          if (!closing) {
            throw new Error(`Wayland close event send failed with errno ${reply.errno}`)
          }
        })
        .catch((error: unknown) => {
          if (!closing) recordFatalError(error)
        })
    },
    waitForFrame(frameNumber: number): Promise<FrameSize> {
      if (fatalError !== null) return Promise.reject(fatalError)
      const existing = publishedFrames.get(frameNumber)
      if (existing) return Promise.resolve(existing)
      return new Promise((resolve, reject) => {
        frameWaiters.set(frameNumber, { resolve, reject })
      })
    },
    async close(): Promise<void> {
      const initialDisposal = disposeActiveBinding(true)
      closing = true
      activeClient = -1
      for (const [id, resolve] of pendingReplies) {
        pendingReplies.delete(id)
        resolve({ op: "reply", id, errno: -1 })
      }
      await listener.close()
      const inFlight: Promise<unknown>[] = [initialDisposal].concat(
        Array.from(recvLoops),
        [pumpChain, sendChain],
        Array.from(pendingDisposals),
      )
      await collectSettledErrors(inFlight)
      const lateDisposal = disposeActiveBinding(true)
      await collectSettledErrors([lateDisposal].concat(Array.from(pendingDisposals)))
      for (const entry of pendingTeardownRevocations) {
        if (!entry.client.signal.aborted) {
          recordFatalError(entry.error)
        }
      }
      pendingTeardownRevocations.length = 0
      if (fatalError !== null) {
        const err = fatalError
        fatalError = null
        throw err
      }
    },
  }
}
