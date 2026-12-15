import type { DisplayGpuBinding, DisplayGpuClient, DisplaySurface } from "@waffle-os/runtime"
import type {
  LocalSocketEvent,
  RuntimeLocalListener,
} from "../../../node_modules/@waffle-os/runtime/browser/net/local-listener.ts"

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

type ObjKind =
  | "display"
  | "registry"
  | "compositor"
  | "xdg_wm_base"
  | "wl_surface"
  | "xdg_surface"
  | "xdg_toplevel"
  | "gpu_manager"
  | "gpu_surface"
  | "wl_buffer"

interface RedeemedBuffer {
  readonly bufferId: number
  readonly ticket: number
  readonly width: number
  readonly height: number
  readonly binding: DisplayGpuBinding
}

function encodeMessage(objectId: number, opcode: number, payload: Uint8Array): Uint8Array {
  const total = 8 + payload.byteLength
  const out = new Uint8Array(total)
  const dv = new DataView(out.buffer)
  dv.setUint32(0, objectId, true)
  dv.setUint32(4, ((total << 16) | (opcode & 0xffff)) >>> 0, true)
  out.set(payload, 8)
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

export interface WinkWaylandCompositor {
  sendPing(): void
  sendResize(width: number, height: number): void
  sendClose(): void
  waitForFrame(frameNumber: number): Promise<{ readonly width: number; readonly height: number }>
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
  const objects = new Map<number, ObjKind>([[WL.DISPLAY_ID, "display"]])
  const buffers = new Map<number, RedeemedBuffer>()
  let wmBaseId = 0
  let xdgSurfaceId = 0
  let xdgToplevelId = 0
  let gpuSurfaceId = 0
  let activeBinding: DisplayGpuBinding | null = null
  let pendingBufferId = 0
  let initialConfigured = false
  let nextSerial = 1
  let nextResizeGen = 1
  let pendingResizeSerial = 0
  let frameCount = 0
  const frameWaiters = new Map<
    number,
    { resolve: (info: { width: number; height: number }) => void }
  >()
  const publishedFrames = new Map<number, { width: number; height: number }>()
  const pendingReplies = new Map<number, (ev: Extract<LocalSocketEvent, { op: "reply" }>) => void>()
  let pumpChain = Promise.resolve()
  let sendChain = Promise.resolve()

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
    if (client < 0) return
    sendChain = sendChain.then(async () => {
      if (activeClient !== client) return
      await rpc({ op: "send", client, data: bytes })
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
    if (opcode === WL.DISPLAY_GET_REGISTRY) {
      const regId = dv.getUint32(8, true)
      objects.set(regId, "registry")
      sendBytes(encodeRegistryGlobal(regId, WL.GLOBAL_COMPOSITOR, "wl_compositor", 4))
      sendBytes(encodeRegistryGlobal(regId, WL.GLOBAL_XDG_WM_BASE, "xdg_wm_base", 1))
      sendBytes(
        encodeRegistryGlobal(regId, WL.GLOBAL_WEBGPU_MANAGER, "waffle_webgpu_manager_v1", 1),
      )
    }
  }

  const handleRegistryBind = (dv: DataView, u8: Uint8Array): void => {
    const { text, next } = readWlString(dv, u8, 12)
    const newId = dv.getUint32(next + 4, true)
    if (text === "wl_compositor") {
      objects.set(newId, "compositor")
      return
    }
    if (text === "xdg_wm_base") {
      wmBaseId = newId
      objects.set(newId, "xdg_wm_base")
      return
    }
    if (text === "waffle_webgpu_manager_v1") {
      objects.set(newId, "gpu_manager")
    }
  }

  const handleGpuGetSurface = async (newId: number): Promise<void> => {
    objects.set(newId, "gpu_surface")
    gpuSurfaceId = newId
    if (activeBinding) {
      await activeBinding.dispose()
      activeBinding = null
    }
    const gpuClient = await waitGpuClient()
    const binding = await gpuClient.bind(displaySurface, nextResizeGen++)
    activeBinding = binding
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
    await buf.binding.commit(buf.ticket)
    sendBytes(encodeMessage(buf.bufferId, WL.BUFFER_EVENT_RELEASE, new Uint8Array(0)))
    frameCount += 1
    const info = { width: buf.width, height: buf.height }
    publishedFrames.set(frameCount, info)
    const waiter = frameWaiters.get(frameCount)
    if (waiter) {
      frameWaiters.delete(frameCount)
      waiter.resolve(info)
    }
  }

  const handleAckConfigure = async (serial: number): Promise<void> => {
    if (pendingResizeSerial === 0 || serial !== pendingResizeSerial) return
    pendingResizeSerial = 0
    if (gpuSurfaceId !== 0) {
      sendBytes(
        encodeMessage(gpuSurfaceId, WL.GPU_SURF_EVENT_REVOKED, u32Words([WL.REVOKE_RESIZED])),
      )
    }
    if (activeBinding) {
      const old = activeBinding
      activeBinding = null
      await old.dispose()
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
      if (activeBinding) {
        const old = activeBinding
        activeBinding = null
        await old.dispose()
      }
      sendBytes(encodeMessage(WL.DISPLAY_ID, WL.DISPLAY_EVENT_DELETE_ID, u32Words([objectId])))
      return
    }
    if (opcode === WL.GPU_SURF_REDEEM_TICKET && activeBinding) {
      const bufferId = dv.getUint32(8, true)
      const ticket = dv.getUint32(12, true)
      const width = dv.getUint32(20, true)
      const height = dv.getUint32(24, true)
      objects.set(bufferId, "wl_buffer")
      buffers.set(bufferId, { bufferId, ticket, width, height, binding: activeBinding })
      return
    }
    if (opcode === WL.GPU_SURF_ABANDON_TICKET && activeBinding) {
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
    if (kind === "display") {
      handleDisplayReq(opcode, dv)
      return
    }
    if (kind === "registry" && opcode === WL.REGISTRY_BIND) {
      handleRegistryBind(dv, msgBytes)
      return
    }
    if (kind === "compositor" && opcode === WL.COMPOSITOR_CREATE_SURFACE) {
      objects.set(dv.getUint32(8, true), "wl_surface")
      return
    }
    if (kind === "xdg_wm_base") {
      if (opcode === WL.XDG_WM_BASE_GET_SURFACE) {
        xdgSurfaceId = dv.getUint32(8, true)
        objects.set(xdgSurfaceId, "xdg_surface")
      }
      return
    }
    if (kind === "xdg_surface") {
      if (opcode === WL.XDG_SURFACE_GET_TOPLEVEL) {
        xdgToplevelId = dv.getUint32(8, true)
        objects.set(xdgToplevelId, "xdg_toplevel")
      } else if (opcode === WL.XDG_SURFACE_ACK_CONFIGURE) {
        await handleAckConfigure(dv.getUint32(8, true))
      }
      return
    }
    if (kind === "wl_surface") {
      if (opcode === WL.SURFACE_ATTACH) {
        pendingBufferId = dv.getUint32(8, true)
      } else if (opcode === WL.SURFACE_COMMIT) {
        await handleSurfaceCommit()
      }
      return
    }
    if (kind === "gpu_manager") {
      if (opcode === WL.GPU_MGR_GET_SURFACE) {
        await handleGpuGetSurface(dv.getUint32(8, true))
      } else if (opcode === WL.GPU_MGR_DESTROY) {
        objects.delete(objectId)
        sendBytes(encodeMessage(WL.DISPLAY_ID, WL.DISPLAY_EVENT_DELETE_ID, u32Words([objectId])))
      }
      return
    }
    if (kind === "gpu_surface") {
      await handleGpuSurfaceReq(objectId, opcode, dv)
      return
    }
    if (kind === "wl_buffer" && opcode === WL.BUFFER_DESTROY) {
      buffers.delete(objectId)
      objects.delete(objectId)
      sendBytes(encodeMessage(WL.DISPLAY_ID, WL.DISPLAY_EVENT_DELETE_ID, u32Words([objectId])))
    }
  }

  const consumeRecvBuffer = async (): Promise<void> => {
    while (recvBuf.byteLength >= 8) {
      const dv = new DataView(recvBuf.buffer, recvBuf.byteOffset, recvBuf.byteLength)
      const objectId = dv.getUint32(0, true)
      const sizeOp = dv.getUint32(4, true)
      const size = sizeOp >>> 16
      const opcode = sizeOp & 0xffff
      if (size < 8 || recvBuf.byteLength < size) break
      const msg = recvBuf.slice(0, size)
      recvBuf = recvBuf.slice(size)
      await dispatchMessage(objectId, opcode, msg)
    }
  }

  const startRecvLoop = (client: number): void => {
    const step = async (): Promise<void> => {
      while (activeClient === client) {
        const reply = await rpc({ op: "receive", client, length: 16384, capacity: 0 })
        if (reply.errno !== 0 || !reply.data || reply.data.byteLength === 0) break
        const combined = new Uint8Array(recvBuf.byteLength + reply.data.byteLength)
        combined.set(recvBuf, 0)
        combined.set(reply.data, recvBuf.byteLength)
        recvBuf = combined
        pumpChain = pumpChain.then(() => consumeRecvBuffer())
        await pumpChain
      }
    }
    void step()
  }

  listener.port.onmessage = ({ data }: MessageEvent<LocalSocketEvent>) => {
    if (data.op === "accepted") {
      activeClient = data.client
      startRecvLoop(data.client)
      return
    }
    const resolve = pendingReplies.get(data.id)
    if (resolve) {
      pendingReplies.delete(data.id)
      resolve(data)
    }
  }

  return {
    sendPing(): void {
      if (wmBaseId !== 0) {
        const serial = nextSerial++
        sendBytes(encodeMessage(wmBaseId, WL.XDG_WM_BASE_EVENT_PING, u32Words([serial])))
      }
    },
    sendResize(width: number, height: number): void {
      sendConfigure(width, height, true)
    },
    sendClose(): void {
      if (xdgToplevelId !== 0) {
        sendBytes(encodeMessage(xdgToplevelId, WL.XDG_TOPLEVEL_EVENT_CLOSE, new Uint8Array(0)))
      }
    },
    waitForFrame(
      frameNumber: number,
    ): Promise<{ readonly width: number; readonly height: number }> {
      const existing = publishedFrames.get(frameNumber)
      if (existing) return Promise.resolve(existing)
      return new Promise((resolve) => {
        frameWaiters.set(frameNumber, { resolve })
      })
    },
    async close(): Promise<void> {
      activeClient = -1
      if (activeBinding) {
        await activeBinding.dispose()
        activeBinding = null
      }
      await listener.close()
    },
  }
}
