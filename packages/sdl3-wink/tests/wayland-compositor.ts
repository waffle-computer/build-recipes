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
  GLOBAL_OUTPUT: 4,
  GLOBAL_SEAT: 5,
  GLOBAL_FRACTIONAL_SCALE: 6,
  DISPLAY_SYNC: 0,
  DISPLAY_GET_REGISTRY: 1,
  DISPLAY_EVENT_DELETE_ID: 1,
  CALLBACK_EVENT_DONE: 0,
  REGISTRY_BIND: 0,
  REGISTRY_EVENT_GLOBAL: 0,
  COMPOSITOR_CREATE_SURFACE: 0,
  SURFACE_DESTROY: 0,
  SURFACE_ATTACH: 1,
  SURFACE_FRAME: 3,
  SURFACE_COMMIT: 6,
  BUFFER_DESTROY: 0,
  BUFFER_EVENT_RELEASE: 0,
  XDG_WM_BASE_GET_SURFACE: 2,
  XDG_WM_BASE_PONG: 3,
  XDG_WM_BASE_EVENT_PING: 0,
  XDG_SURFACE_DESTROY: 0,
  XDG_SURFACE_GET_TOPLEVEL: 1,
  XDG_SURFACE_ACK_CONFIGURE: 4,
  XDG_SURFACE_EVENT_CONFIGURE: 0,
  XDG_TOPLEVEL_DESTROY: 0,
  XDG_TOPLEVEL_SET_TITLE: 2,
  XDG_TOPLEVEL_EVENT_CONFIGURE: 0,
  XDG_TOPLEVEL_EVENT_CLOSE: 1,
  OUTPUT_EVENT_GEOMETRY: 0,
  OUTPUT_EVENT_MODE: 1,
  OUTPUT_EVENT_DONE: 2,
  OUTPUT_EVENT_SCALE: 3,
  OUTPUT_MODE_CURRENT_PREFERRED: 3,
  OUTPUT_WIDTH: 1280,
  OUTPUT_HEIGHT: 720,
  OUTPUT_REFRESH_MHZ: 60000,
  SEAT_GET_POINTER: 0,
  SEAT_GET_KEYBOARD: 1,
  SEAT_RELEASE: 3,
  SEAT_EVENT_CAPABILITIES: 0,
  SEAT_EVENT_NAME: 1,
  SEAT_CAP_POINTER_AND_KEYBOARD: 3,
  POINTER_RELEASE: 1,
  POINTER_EVENT_ENTER: 0,
  POINTER_EVENT_LEAVE: 1,
  POINTER_EVENT_MOTION: 2,
  POINTER_EVENT_BUTTON: 3,
  POINTER_EVENT_FRAME: 5,
  BTN_LEFT: 0x110,
  BUTTON_RELEASED: 0,
  BUTTON_PRESSED: 1,
  KEYBOARD_RELEASE: 0,
  KEYBOARD_EVENT_KEYMAP: 0,
  KEYBOARD_EVENT_ENTER: 1,
  KEYBOARD_EVENT_LEAVE: 2,
  KEYBOARD_EVENT_KEY: 3,
  KEYBOARD_EVENT_MODIFIERS: 4,
  KEYBOARD_EVENT_REPEAT_INFO: 5,
  KEYBOARD_KEYMAP_XKB_V1: 1,
  KEY_RELEASED: 0,
  KEY_PRESSED: 1,
  KEY_REPEAT_RATE: 25,
  KEY_REPEAT_DELAY_MS: 400,
  FRAC_MGR_DESTROY: 0,
  FRAC_MGR_GET_SCALE: 1,
  FRAC_SCALE_DESTROY: 0,
  FRAC_SCALE_EVENT_PREFERRED: 0,
  GPU_MGR_DESTROY: 0,
  GPU_MGR_GET_SURFACE: 1,
  GPU_SURF_DESTROY: 0,
  GPU_SURF_REDEEM_TICKET: 1,
  GPU_SURF_ABANDON_TICKET: 2,
  GPU_SURF_EVENT_BOUND: 0,
  GPU_SURF_EVENT_REVOKED: 1,
  REVOKE_RESIZED: 2,
  WL_FIXED_SCALE: 256,
} as const

export const EVDEV_KEYS = {
  Q: 16,
  R: 19,
  N: 49,
  SPACE: 57,
} as const

export const US_XKB_KEYMAP_TEXT = `xkb_keymap {
xkb_keycodes "evdev" {
\tminimum = 8;
\tmaximum = 255;
\t<ESC>  = 9;
\t<AD01> = 24;
\t<AD04> = 27;
\t<AB06> = 57;
\t<SPCE> = 65;
};
xkb_types "basic" {
\ttype "ONE_LEVEL" {
\t\tmodifiers = none;
\t\tlevel_name[Level1] = "Any";
\t};
\ttype "ALPHABETIC" {
\t\tmodifiers = Shift;
\t\tmap[Shift] = Level2;
\t\tlevel_name[Level1] = "Base";
\t\tlevel_name[Level2] = "Shift";
\t};
};
xkb_compatibility "basic" {
\tinterpret.useModMapMods = AnyLevel;
};
xkb_symbols "pc+us" {
\tname[group1]="English (US)";
\tkey <ESC>  { [ Escape ] };
\tkey <AD01> { [ q, Q ] };
\tkey <AD04> { [ r, R ] };
\tkey <AB06> { [ n, N ] };
\tkey <SPCE> { [ space ] };
};
};
`

type ObjKind =
  | "display"
  | "registry"
  | "compositor"
  | "xdg_wm_base"
  | "wl_surface"
  | "xdg_surface"
  | "xdg_toplevel"
  | "wl_output"
  | "wl_seat"
  | "wl_pointer"
  | "wl_keyboard"
  | "frac_manager"
  | "frac_scale"
  | "gpu_manager"
  | "gpu_surface"
  | "wl_buffer"

export interface PresentedFrameInfo {
  readonly frameNumber: number
  readonly width: number
  readonly height: number
}

interface WindowSlot {
  readonly slotIndex: number
  readonly wlSurfaceId: number
  readonly displaySurface: DisplaySurface
  readonly canvas: HTMLCanvasElement
  xdgSurfaceId: number
  xdgToplevelId: number
  gpuSurfaceId: number
  fracScaleId: number
  title: string
  activeBinding: DisplayGpuBinding | null
  pendingBufferId: number
  pendingFrameCallbacks: number[]
  initialConfigured: boolean
  nextResizeGen: number
  pendingResizeSerial: number
  frameCount: number
  readonly publishedFrames: Map<number, PresentedFrameInfo>
  readonly frameWaiters: Map<number, (info: PresentedFrameInfo) => void>
}

interface RedeemedBuffer {
  readonly bufferId: number
  readonly slot: WindowSlot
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

function encodeWlString(text: string): Uint8Array {
  const raw = new TextEncoder().encode(`${text}\0`)
  const padded = Math.ceil(raw.byteLength / 4) * 4
  const out = new Uint8Array(4 + padded)
  new DataView(out.buffer).setUint32(0, raw.byteLength, true)
  out.set(raw, 4)
  return out
}

function concatBytes(parts: readonly Uint8Array[]): Uint8Array {
  let total = 0
  for (const part of parts) {
    total += part.byteLength
  }
  const out = new Uint8Array(total)
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.byteLength
  }
  return out
}

function encodeRegistryGlobal(
  registryId: number,
  globalName: number,
  iface: string,
  version: number,
): Uint8Array {
  const payload = concatBytes([u32Words([globalName]), encodeWlString(iface), u32Words([version])])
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

function wlFixed(value: number): number {
  return Math.round(value * WL.WL_FIXED_SCALE) | 0
}

export interface MultiWindowWaylandCompositor {
  waitForWindow(slotIndex: number): Promise<HTMLCanvasElement>
  getWindowTitle(slotIndex: number): string
  getFrameCount(slotIndex: number): number
  waitForFrame(slotIndex: number, frameNumber: number): Promise<PresentedFrameInfo>
  sendResize(slotIndex: number, width: number, height: number): void
  sendFractionalScale(slotIndex: number, scaleNumerator120: number): void
  sendPointerDrag(slotIndex: number, x0: number, y0: number, x1: number, y1: number): void
  sendPointerClick(slotIndex: number, x: number, y: number): void
  sendKey(slotIndex: number, evdevCode: number): void
  sendClose(slotIndex: number): void
  close(): Promise<void>
}

export interface CompositorOptions {
  readonly listener: RuntimeLocalListener
  readonly keymapHandle: string
  readonly keymapSize: number
  readonly waitGpuClient: () => Promise<DisplayGpuClient>
  readonly createDisplaySurface: (slotIndex: number) => {
    readonly canvas: HTMLCanvasElement
    readonly surface: DisplaySurface
  }
}

export function startMultiWindowWaylandCompositor(
  options: CompositorOptions,
): MultiWindowWaylandCompositor {
  const { listener, keymapHandle, keymapSize, waitGpuClient, createDisplaySurface } = options
  let reqId = 1
  let activeClient = -1
  let recvBuf: Uint8Array = new Uint8Array(0)
  let nextSerial = 1
  let nextSlotIndex = 1
  let nextTimestamp = 100
  let pointerId = 0
  let keyboardId = 0
  let pointerFocusSurfaceId = 0
  let keyboardFocusSurfaceId = 0

  const objects = new Map<number, ObjKind>([[WL.DISPLAY_ID, "display"]])
  const slotsByIndex = new Map<number, WindowSlot>()
  const slotsByWlSurface = new Map<number, WindowSlot>()
  const slotsByXdgSurface = new Map<number, WindowSlot>()
  const slotsByToplevel = new Map<number, WindowSlot>()
  const slotsByGpuSurface = new Map<number, WindowSlot>()
  const slotsByFracScale = new Map<number, WindowSlot>()
  const buffers = new Map<number, RedeemedBuffer>()
  const windowWaiters = new Map<number, (canvas: HTMLCanvasElement) => void>()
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

  const sendBytes = (bytes: Uint8Array, handles?: readonly string[]): void => {
    const client = activeClient
    if (client < 0) return
    sendChain = sendChain.then(async () => {
      if (activeClient !== client) return
      const msg: Record<string, unknown> = { op: "send", client, data: bytes }
      if (handles && handles.length > 0) {
        msg.handles = handles
      }
      await rpc(msg)
    })
  }

  const sendDeleteId = (objectId: number): void => {
    sendBytes(encodeMessage(WL.DISPLAY_ID, WL.DISPLAY_EVENT_DELETE_ID, u32Words([objectId])))
  }

  const sendConfigure = (slot: WindowSlot, width: number, height: number, isResize: boolean) => {
    if (slot.xdgToplevelId === 0 || slot.xdgSurfaceId === 0) return
    const serial = nextSerial++
    if (isResize) {
      slot.pendingResizeSerial = serial
    }
    sendBytes(
      encodeMessage(
        slot.xdgToplevelId,
        WL.XDG_TOPLEVEL_EVENT_CONFIGURE,
        u32Words([width, height, 0]),
      ),
    )
    sendBytes(encodeMessage(slot.xdgSurfaceId, WL.XDG_SURFACE_EVENT_CONFIGURE, u32Words([serial])))
  }

  const ensureWindowSlot = (wlSurfaceId: number): WindowSlot => {
    const existing = slotsByWlSurface.get(wlSurfaceId)
    if (existing) return existing
    const slotIndex = nextSlotIndex++
    const created = createDisplaySurface(slotIndex)
    const slot: WindowSlot = {
      slotIndex,
      wlSurfaceId,
      displaySurface: created.surface,
      canvas: created.canvas,
      xdgSurfaceId: 0,
      xdgToplevelId: 0,
      gpuSurfaceId: 0,
      fracScaleId: 0,
      title: "",
      activeBinding: null,
      pendingBufferId: 0,
      pendingFrameCallbacks: [],
      initialConfigured: false,
      nextResizeGen: 1,
      pendingResizeSerial: 0,
      frameCount: 0,
      publishedFrames: new Map(),
      frameWaiters: new Map(),
    }
    slotsByIndex.set(slotIndex, slot)
    slotsByWlSurface.set(wlSurfaceId, slot)
    return slot
  }

  const handleDisplayReq = (opcode: number, dv: DataView): void => {
    if (opcode === WL.DISPLAY_SYNC) {
      const cbId = dv.getUint32(8, true)
      sendBytes(encodeMessage(cbId, WL.CALLBACK_EVENT_DONE, u32Words([0])))
      sendDeleteId(cbId)
      return
    }
    if (opcode !== WL.DISPLAY_GET_REGISTRY) return
    const regId = dv.getUint32(8, true)
    objects.set(regId, "registry")
    sendBytes(encodeRegistryGlobal(regId, WL.GLOBAL_COMPOSITOR, "wl_compositor", 4))
    sendBytes(encodeRegistryGlobal(regId, WL.GLOBAL_XDG_WM_BASE, "xdg_wm_base", 1))
    sendBytes(encodeRegistryGlobal(regId, WL.GLOBAL_WEBGPU_MANAGER, "waffle_webgpu_manager_v1", 1))
    sendBytes(encodeRegistryGlobal(regId, WL.GLOBAL_OUTPUT, "wl_output", 4))
    sendBytes(encodeRegistryGlobal(regId, WL.GLOBAL_SEAT, "wl_seat", 5))
    sendBytes(
      encodeRegistryGlobal(regId, WL.GLOBAL_FRACTIONAL_SCALE, "wp_fractional_scale_manager_v1", 1),
    )
  }

  const sendOutputInitialEvents = (outputId: number): void => {
    const geom = concatBytes([
      u32Words([0, 0, 320, 180, 0]),
      encodeWlString("Waffle"),
      encodeWlString("Virtual Display"),
      u32Words([0]),
    ])
    sendBytes(encodeMessage(outputId, WL.OUTPUT_EVENT_GEOMETRY, geom))
    sendBytes(
      encodeMessage(
        outputId,
        WL.OUTPUT_EVENT_MODE,
        u32Words([
          WL.OUTPUT_MODE_CURRENT_PREFERRED,
          WL.OUTPUT_WIDTH,
          WL.OUTPUT_HEIGHT,
          WL.OUTPUT_REFRESH_MHZ,
        ]),
      ),
    )
    sendBytes(encodeMessage(outputId, WL.OUTPUT_EVENT_SCALE, u32Words([1])))
    sendBytes(encodeMessage(outputId, WL.OUTPUT_EVENT_DONE, new Uint8Array(0)))
  }

  const handleRegistryBind = (dv: DataView, u8: Uint8Array): void => {
    const { text, next } = readWlString(dv, u8, 12)
    const newId = dv.getUint32(next + 4, true)
    if (text === "wl_compositor") {
      objects.set(newId, "compositor")
      return
    }
    if (text === "xdg_wm_base") {
      objects.set(newId, "xdg_wm_base")
      return
    }
    if (text === "waffle_webgpu_manager_v1") {
      objects.set(newId, "gpu_manager")
      return
    }
    if (text === "wl_output") {
      objects.set(newId, "wl_output")
      sendOutputInitialEvents(newId)
      return
    }
    if (text === "wl_seat") {
      objects.set(newId, "wl_seat")
      sendBytes(
        encodeMessage(
          newId,
          WL.SEAT_EVENT_CAPABILITIES,
          u32Words([WL.SEAT_CAP_POINTER_AND_KEYBOARD]),
        ),
      )
      sendBytes(encodeMessage(newId, WL.SEAT_EVENT_NAME, encodeWlString("seat0")))
      return
    }
    if (text === "wp_fractional_scale_manager_v1") {
      objects.set(newId, "frac_manager")
    }
  }

  const handleSeatReq = (objectId: number, opcode: number, dv: DataView): void => {
    if (opcode === WL.SEAT_GET_POINTER) {
      pointerId = dv.getUint32(8, true)
      objects.set(pointerId, "wl_pointer")
      return
    }
    if (opcode === WL.SEAT_GET_KEYBOARD) {
      keyboardId = dv.getUint32(8, true)
      objects.set(keyboardId, "wl_keyboard")
      sendBytes(
        encodeMessage(
          keyboardId,
          WL.KEYBOARD_EVENT_KEYMAP,
          u32Words([WL.KEYBOARD_KEYMAP_XKB_V1, keymapSize]),
        ),
        [keymapHandle],
      )
      sendBytes(
        encodeMessage(
          keyboardId,
          WL.KEYBOARD_EVENT_REPEAT_INFO,
          u32Words([WL.KEY_REPEAT_RATE, WL.KEY_REPEAT_DELAY_MS]),
        ),
      )
      return
    }
    if (opcode === WL.SEAT_RELEASE) {
      objects.delete(objectId)
      sendDeleteId(objectId)
    }
  }

  const handleGpuGetSurface = async (newId: number, wlSurfaceId: number): Promise<void> => {
    const slot = ensureWindowSlot(wlSurfaceId)
    objects.set(newId, "gpu_surface")
    slotsByGpuSurface.set(newId, slot)
    slot.gpuSurfaceId = newId
    if (slot.activeBinding) {
      await slot.activeBinding.dispose()
      slot.activeBinding = null
    }
    const gpuClient = await waitGpuClient()
    const binding = await gpuClient.bind(slot.displaySurface, slot.nextResizeGen++)
    slot.activeBinding = binding
    sendBytes(
      encodeMessage(
        newId,
        WL.GPU_SURF_EVENT_BOUND,
        u32Words([binding.id, binding.resizeGeneration]),
      ),
    )
  }

  const handleSurfaceCommit = async (wlSurfaceId: number): Promise<void> => {
    const slot = slotsByWlSurface.get(wlSurfaceId)
    if (!slot) return
    if (!slot.initialConfigured && slot.xdgToplevelId !== 0) {
      slot.initialConfigured = true
      sendConfigure(slot, 0, 0, false)
      return
    }
    const callbacks = slot.pendingFrameCallbacks.splice(0)
    if (slot.pendingBufferId === 0) {
      for (const cbId of callbacks) {
        sendBytes(encodeMessage(cbId, WL.CALLBACK_EVENT_DONE, u32Words([nextTimestamp++])))
        sendDeleteId(cbId)
      }
      return
    }
    const buf = buffers.get(slot.pendingBufferId)
    slot.pendingBufferId = 0
    if (!buf) return
    await buf.binding.commit(buf.ticket)
    sendBytes(encodeMessage(buf.bufferId, WL.BUFFER_EVENT_RELEASE, new Uint8Array(0)))
    for (const cbId of callbacks) {
      sendBytes(encodeMessage(cbId, WL.CALLBACK_EVENT_DONE, u32Words([nextTimestamp++])))
      sendDeleteId(cbId)
    }
    slot.frameCount += 1
    const info: PresentedFrameInfo = {
      frameNumber: slot.frameCount,
      width: buf.width,
      height: buf.height,
    }
    slot.publishedFrames.set(slot.frameCount, info)
    const waiter = slot.frameWaiters.get(slot.frameCount)
    if (waiter) {
      slot.frameWaiters.delete(slot.frameCount)
      waiter(info)
    }
  }

  const disposeSlotBinding = async (slot: WindowSlot): Promise<void> => {
    if (!slot.activeBinding) return
    const old = slot.activeBinding
    slot.activeBinding = null
    await old.dispose()
  }

  const handleAckConfigure = async (xdgSurfaceId: number, serial: number): Promise<void> => {
    const slot = slotsByXdgSurface.get(xdgSurfaceId)
    if (!slot || slot.pendingResizeSerial === 0 || serial !== slot.pendingResizeSerial) return
    slot.pendingResizeSerial = 0
    if (slot.gpuSurfaceId !== 0) {
      sendBytes(
        encodeMessage(slot.gpuSurfaceId, WL.GPU_SURF_EVENT_REVOKED, u32Words([WL.REVOKE_RESIZED])),
      )
    }
    await disposeSlotBinding(slot)
  }

  const handleGpuSurfaceReq = async (
    objectId: number,
    opcode: number,
    dv: DataView,
  ): Promise<void> => {
    const slot = slotsByGpuSurface.get(objectId)
    if (opcode === WL.GPU_SURF_DESTROY) {
      objects.delete(objectId)
      slotsByGpuSurface.delete(objectId)
      if (slot && slot.gpuSurfaceId === objectId) {
        slot.gpuSurfaceId = 0
        await disposeSlotBinding(slot)
      }
      sendDeleteId(objectId)
      return
    }
    if (!slot || !slot.activeBinding) return
    if (opcode === WL.GPU_SURF_REDEEM_TICKET) {
      const bufferId = dv.getUint32(8, true)
      const ticket = dv.getUint32(12, true)
      const width = dv.getUint32(20, true)
      const height = dv.getUint32(24, true)
      objects.set(bufferId, "wl_buffer")
      buffers.set(bufferId, {
        bufferId,
        slot,
        ticket,
        width,
        height,
        binding: slot.activeBinding,
      })
      return
    }
    if (opcode === WL.GPU_SURF_ABANDON_TICKET) {
      await slot.activeBinding.abandon(dv.getUint32(8, true))
    }
  }

  const handleSurfaceReq = async (
    objectId: number,
    opcode: number,
    dv: DataView,
  ): Promise<void> => {
    const slot = slotsByWlSurface.get(objectId)
    if (opcode === WL.SURFACE_ATTACH && slot) {
      slot.pendingBufferId = dv.getUint32(8, true)
      return
    }
    if (opcode === WL.SURFACE_FRAME && slot) {
      slot.pendingFrameCallbacks.push(dv.getUint32(8, true))
      return
    }
    if (opcode === WL.SURFACE_COMMIT) {
      await handleSurfaceCommit(objectId)
      return
    }
    if (opcode !== WL.SURFACE_DESTROY) return
    objects.delete(objectId)
    if (pointerFocusSurfaceId === objectId) pointerFocusSurfaceId = 0
    if (keyboardFocusSurfaceId === objectId) keyboardFocusSurfaceId = 0
    if (slot) {
      slotsByWlSurface.delete(objectId)
      await disposeSlotBinding(slot)
    }
    sendDeleteId(objectId)
  }

  const handleXdgSurfaceReq = async (
    objectId: number,
    opcode: number,
    dv: DataView,
  ): Promise<void> => {
    const slot = slotsByXdgSurface.get(objectId)
    if (opcode === WL.XDG_SURFACE_GET_TOPLEVEL && slot) {
      const toplevelId = dv.getUint32(8, true)
      slot.xdgToplevelId = toplevelId
      objects.set(toplevelId, "xdg_toplevel")
      slotsByToplevel.set(toplevelId, slot)
      const waiter = windowWaiters.get(slot.slotIndex)
      if (waiter) {
        windowWaiters.delete(slot.slotIndex)
        waiter(slot.canvas)
      }
      return
    }
    if (opcode === WL.XDG_SURFACE_ACK_CONFIGURE) {
      await handleAckConfigure(objectId, dv.getUint32(8, true))
      return
    }
    if (opcode === WL.XDG_SURFACE_DESTROY) {
      objects.delete(objectId)
      slotsByXdgSurface.delete(objectId)
      if (slot) slot.xdgSurfaceId = 0
      sendDeleteId(objectId)
    }
  }

  const handleToplevelReq = (
    objectId: number,
    opcode: number,
    dv: DataView,
    msgBytes: Uint8Array,
  ): void => {
    const slot = slotsByToplevel.get(objectId)
    if (opcode === WL.XDG_TOPLEVEL_SET_TITLE && slot) {
      slot.title = readWlString(dv, msgBytes, 8).text
      return
    }
    if (opcode === WL.XDG_TOPLEVEL_DESTROY) {
      objects.delete(objectId)
      slotsByToplevel.delete(objectId)
      if (slot) slot.xdgToplevelId = 0
      sendDeleteId(objectId)
    }
  }

  const handleFracManagerReq = (objectId: number, opcode: number, dv: DataView): void => {
    if (opcode === WL.FRAC_MGR_GET_SCALE) {
      const scaleId = dv.getUint32(8, true)
      const wlSurfId = dv.getUint32(12, true)
      const slot = ensureWindowSlot(wlSurfId)
      slot.fracScaleId = scaleId
      objects.set(scaleId, "frac_scale")
      slotsByFracScale.set(scaleId, slot)
      return
    }
    if (opcode === WL.FRAC_MGR_DESTROY) {
      objects.delete(objectId)
      sendDeleteId(objectId)
    }
  }

  const handleGpuManagerReq = async (
    objectId: number,
    opcode: number,
    dv: DataView,
  ): Promise<void> => {
    if (opcode === WL.GPU_MGR_GET_SURFACE) {
      await handleGpuGetSurface(dv.getUint32(8, true), dv.getUint32(12, true))
      return
    }
    if (opcode === WL.GPU_MGR_DESTROY) {
      objects.delete(objectId)
      sendDeleteId(objectId)
    }
  }

  const handleReleaseReq = (kind: ObjKind, objectId: number, opcode: number): boolean => {
    if (kind === "wl_pointer" && opcode === WL.POINTER_RELEASE) {
      objects.delete(objectId)
      if (pointerId === objectId) pointerId = 0
      sendDeleteId(objectId)
      return true
    }
    if (kind === "wl_keyboard" && opcode === WL.KEYBOARD_RELEASE) {
      objects.delete(objectId)
      if (keyboardId === objectId) keyboardId = 0
      sendDeleteId(objectId)
      return true
    }
    if (kind === "frac_scale" && opcode === WL.FRAC_SCALE_DESTROY) {
      const slot = slotsByFracScale.get(objectId)
      if (slot && slot.fracScaleId === objectId) slot.fracScaleId = 0
      slotsByFracScale.delete(objectId)
      objects.delete(objectId)
      sendDeleteId(objectId)
      return true
    }
    if (kind === "wl_buffer" && opcode === WL.BUFFER_DESTROY) {
      buffers.delete(objectId)
      objects.delete(objectId)
      sendDeleteId(objectId)
      return true
    }
    return false
  }

  const dispatchMessage = async (
    objectId: number,
    opcode: number,
    msgBytes: Uint8Array,
  ): Promise<void> => {
    const dv = new DataView(msgBytes.buffer, msgBytes.byteOffset, msgBytes.byteLength)
    const kind = objects.get(objectId)
    if (!kind) return
    if (handleReleaseReq(kind, objectId, opcode)) return
    switch (kind) {
      case "display":
        handleDisplayReq(opcode, dv)
        return
      case "registry":
        if (opcode === WL.REGISTRY_BIND) handleRegistryBind(dv, msgBytes)
        return
      case "compositor":
        if (opcode === WL.COMPOSITOR_CREATE_SURFACE)
          objects.set(dv.getUint32(8, true), "wl_surface")
        return
      case "xdg_wm_base":
        if (opcode === WL.XDG_WM_BASE_GET_SURFACE) {
          const xdgSurfId = dv.getUint32(8, true)
          const slot = ensureWindowSlot(dv.getUint32(12, true))
          slot.xdgSurfaceId = xdgSurfId
          objects.set(xdgSurfId, "xdg_surface")
          slotsByXdgSurface.set(xdgSurfId, slot)
        }
        return
      case "xdg_surface":
        await handleXdgSurfaceReq(objectId, opcode, dv)
        return
      case "xdg_toplevel":
        handleToplevelReq(objectId, opcode, dv, msgBytes)
        return
      case "wl_surface":
        await handleSurfaceReq(objectId, opcode, dv)
        return
      case "wl_seat":
        handleSeatReq(objectId, opcode, dv)
        return
      case "frac_manager":
        handleFracManagerReq(objectId, opcode, dv)
        return
      case "gpu_manager":
        await handleGpuManagerReq(objectId, opcode, dv)
        return
      case "gpu_surface":
        await handleGpuSurfaceReq(objectId, opcode, dv)
        return
      case "wl_output":
      case "wl_pointer":
      case "wl_keyboard":
      case "frac_scale":
      case "wl_buffer":
        return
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
        const reply = await rpc({ op: "receive", client, length: 32768, capacity: 0 })
        if (reply.errno !== 0 || !reply.data || reply.data.byteLength === 0) break
        recvBuf = concatBytes([recvBuf, reply.data])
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

  const ensurePointerFocus = (slot: WindowSlot, x: number, y: number): void => {
    if (pointerId === 0) return
    if (pointerFocusSurfaceId === slot.wlSurfaceId) return
    if (pointerFocusSurfaceId !== 0) {
      sendBytes(
        encodeMessage(
          pointerId,
          WL.POINTER_EVENT_LEAVE,
          u32Words([nextSerial++, pointerFocusSurfaceId]),
        ),
      )
      sendBytes(encodeMessage(pointerId, WL.POINTER_EVENT_FRAME, new Uint8Array(0)))
    }
    pointerFocusSurfaceId = slot.wlSurfaceId
    sendBytes(
      encodeMessage(
        pointerId,
        WL.POINTER_EVENT_ENTER,
        u32Words([nextSerial++, slot.wlSurfaceId, wlFixed(x), wlFixed(y)]),
      ),
    )
    sendBytes(encodeMessage(pointerId, WL.POINTER_EVENT_FRAME, new Uint8Array(0)))
  }

  const ensureKeyboardFocus = (slot: WindowSlot): void => {
    if (keyboardId === 0) return
    if (keyboardFocusSurfaceId === slot.wlSurfaceId) return
    if (keyboardFocusSurfaceId !== 0) {
      sendBytes(
        encodeMessage(
          keyboardId,
          WL.KEYBOARD_EVENT_LEAVE,
          u32Words([nextSerial++, keyboardFocusSurfaceId]),
        ),
      )
    }
    keyboardFocusSurfaceId = slot.wlSurfaceId
    sendBytes(
      encodeMessage(
        keyboardId,
        WL.KEYBOARD_EVENT_ENTER,
        u32Words([nextSerial++, slot.wlSurfaceId, 0]),
      ),
    )
    sendBytes(
      encodeMessage(keyboardId, WL.KEYBOARD_EVENT_MODIFIERS, u32Words([nextSerial++, 0, 0, 0, 0])),
    )
  }

  const sendPointerStep = (x: number, y: number): void => {
    sendBytes(
      encodeMessage(
        pointerId,
        WL.POINTER_EVENT_MOTION,
        u32Words([nextTimestamp++, wlFixed(x), wlFixed(y)]),
      ),
    )
    sendBytes(encodeMessage(pointerId, WL.POINTER_EVENT_FRAME, new Uint8Array(0)))
  }

  return {
    waitForWindow(slotIndex: number): Promise<HTMLCanvasElement> {
      const existing = slotsByIndex.get(slotIndex)
      if (existing && existing.xdgToplevelId !== 0) return Promise.resolve(existing.canvas)
      return new Promise((resolve) => {
        windowWaiters.set(slotIndex, resolve)
      })
    },
    getWindowTitle(slotIndex: number): string {
      return slotsByIndex.get(slotIndex)?.title ?? ""
    },
    getFrameCount(slotIndex: number): number {
      return slotsByIndex.get(slotIndex)?.frameCount ?? 0
    },
    waitForFrame(slotIndex: number, frameNumber: number): Promise<PresentedFrameInfo> {
      const slot = slotsByIndex.get(slotIndex)
      if (!slot) return Promise.reject(new Error(`Unknown window slot ${slotIndex}`))
      const existing = slot.publishedFrames.get(frameNumber)
      if (existing) return Promise.resolve(existing)
      return new Promise((resolve) => {
        slot.frameWaiters.set(frameNumber, resolve)
      })
    },
    sendResize(slotIndex: number, width: number, height: number): void {
      const slot = slotsByIndex.get(slotIndex)
      if (!slot) return
      sendConfigure(slot, width, height, true)
    },
    sendFractionalScale(slotIndex: number, scaleNumerator120: number): void {
      const slot = slotsByIndex.get(slotIndex)
      if (!slot || slot.fracScaleId === 0) return
      sendBytes(
        encodeMessage(
          slot.fracScaleId,
          WL.FRAC_SCALE_EVENT_PREFERRED,
          u32Words([scaleNumerator120]),
        ),
      )
    },
    sendPointerDrag(slotIndex: number, x0: number, y0: number, x1: number, y1: number): void {
      const slot = slotsByIndex.get(slotIndex)
      if (!slot || pointerId === 0) return
      ensurePointerFocus(slot, x0, y0)
      sendPointerStep(x0, y0)
      sendBytes(
        encodeMessage(
          pointerId,
          WL.POINTER_EVENT_BUTTON,
          u32Words([nextSerial++, nextTimestamp++, WL.BTN_LEFT, WL.BUTTON_PRESSED]),
        ),
      )
      sendBytes(encodeMessage(pointerId, WL.POINTER_EVENT_FRAME, new Uint8Array(0)))
      const midX = (x0 + x1) * 0.5
      const midY = (y0 + y1) * 0.5
      sendPointerStep(midX, midY)
      sendPointerStep(x1, y1)
      sendBytes(
        encodeMessage(
          pointerId,
          WL.POINTER_EVENT_BUTTON,
          u32Words([nextSerial++, nextTimestamp++, WL.BTN_LEFT, WL.BUTTON_RELEASED]),
        ),
      )
      sendBytes(encodeMessage(pointerId, WL.POINTER_EVENT_FRAME, new Uint8Array(0)))
    },
    sendPointerClick(slotIndex: number, x: number, y: number): void {
      const slot = slotsByIndex.get(slotIndex)
      if (!slot || pointerId === 0) return
      ensurePointerFocus(slot, x, y)
      sendPointerStep(x, y)
      sendBytes(
        encodeMessage(
          pointerId,
          WL.POINTER_EVENT_BUTTON,
          u32Words([nextSerial++, nextTimestamp++, WL.BTN_LEFT, WL.BUTTON_PRESSED]),
        ),
      )
      sendBytes(encodeMessage(pointerId, WL.POINTER_EVENT_FRAME, new Uint8Array(0)))
      sendBytes(
        encodeMessage(
          pointerId,
          WL.POINTER_EVENT_BUTTON,
          u32Words([nextSerial++, nextTimestamp++, WL.BTN_LEFT, WL.BUTTON_RELEASED]),
        ),
      )
      sendBytes(encodeMessage(pointerId, WL.POINTER_EVENT_FRAME, new Uint8Array(0)))
    },
    sendKey(slotIndex: number, evdevCode: number): void {
      const slot = slotsByIndex.get(slotIndex)
      if (!slot || keyboardId === 0) return
      ensureKeyboardFocus(slot)
      sendBytes(
        encodeMessage(
          keyboardId,
          WL.KEYBOARD_EVENT_KEY,
          u32Words([nextSerial++, nextTimestamp++, evdevCode, WL.KEY_PRESSED]),
        ),
      )
      sendBytes(
        encodeMessage(
          keyboardId,
          WL.KEYBOARD_EVENT_KEY,
          u32Words([nextSerial++, nextTimestamp++, evdevCode, WL.KEY_RELEASED]),
        ),
      )
    },
    sendClose(slotIndex: number): void {
      const slot = slotsByIndex.get(slotIndex)
      if (!slot || slot.xdgToplevelId === 0) return
      sendBytes(encodeMessage(slot.xdgToplevelId, WL.XDG_TOPLEVEL_EVENT_CLOSE, new Uint8Array(0)))
    },
    async close(): Promise<void> {
      activeClient = -1
      for (const slot of slotsByIndex.values()) {
        if (slot.activeBinding) {
          await slot.activeBinding.dispose()
          slot.activeBinding = null
        }
      }
      await listener.close()
    },
  }
}
