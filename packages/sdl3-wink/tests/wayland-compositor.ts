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
  GLOBAL_DATA_DEVICE_MANAGER: 7,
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
  OUTPUT_PHYS_W_MM: 320,
  OUTPUT_PHYS_H_MM: 180,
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
  DATA_DEVICE_MGR_CREATE_DATA_SOURCE: 0,
  DATA_DEVICE_MGR_GET_DATA_DEVICE: 1,
  DATA_DEVICE_MGR_RELEASE: 2,
  DATA_DEVICE_SET_SELECTION: 1,
  DATA_DEVICE_RELEASE: 2,
  DATA_SOURCE_OFFER: 0,
  DATA_SOURCE_DESTROY: 1,
  DATA_SOURCE_EVENT_SEND: 1,
  REVOKE_RESIZED: 2,
  WL_FIXED_SCALE: 256,
} as const

const OBJ_KIND = {
  DISPLAY: "display",
  REGISTRY: "registry",
  COMPOSITOR: "compositor",
  XDG_WM_BASE: "xdg_wm_base",
  WL_SURFACE: "wl_surface",
  XDG_SURFACE: "xdg_surface",
  XDG_TOPLEVEL: "xdg_toplevel",
  WL_OUTPUT: "wl_output",
  WL_SEAT: "wl_seat",
  WL_POINTER: "wl_pointer",
  WL_KEYBOARD: "wl_keyboard",
  FRAC_MANAGER: "frac_manager",
  FRAC_SCALE: "frac_scale",
  GPU_MANAGER: "gpu_manager",
  GPU_SURFACE: "gpu_surface",
  WL_BUFFER: "wl_buffer",
  DATA_DEVICE_MANAGER: "wl_data_device_manager",
  DATA_DEVICE: "wl_data_device",
  DATA_SOURCE: "wl_data_source",
} as const

type ObjKind = (typeof OBJ_KIND)[keyof typeof OBJ_KIND]

const WL_IFACE = {
  COMPOSITOR: "wl_compositor",
  XDG_WM_BASE: "xdg_wm_base",
  WEBGPU_MANAGER: "waffle_webgpu_manager_v1",
  OUTPUT: "wl_output",
  SEAT: "wl_seat",
  FRACTIONAL_SCALE: "wp_fractional_scale_manager_v1",
  DATA_DEVICE_MANAGER: "wl_data_device_manager",
} as const

const SOCKET_OP = {
  ACCEPTED: "accepted",
  RECEIVE: "receive",
  REPLY: "reply",
  SEND: "send",
} as const

const NO_OBJECT_ID = 0
const NO_SERIAL = 0
const INITIAL_RESIZE_GEN = 1
const NO_ACTIVE_CLIENT = -1
const DISCONNECTED_ERRNO = -1
const WL_OPCODE_MASK = 0xffff
const WL_HEADER_BYTES = 8
const WL_RECV_CHUNK_BYTES = 32768
const WL_COMPOSITOR_VER = 4
const WL_OUTPUT_VER = 4
const WL_SEAT_VER = 5
const WL_DATA_DEVICE_MANAGER_VER = 3
const WL_SINGLE_VER = 1
const CLIPBOARD_READ_CHUNK_BYTES = 4096
const WASI_ECONNABORTED = 13
const WASI_ECONNRESET = 15
const WASI_ENOTCONN = 53
const WASI_EPIPE = 64
const PEER_DISCONNECT_ERRNOS: ReadonlySet<number> = new Set([
  DISCONNECTED_ERRNO,
  WASI_ECONNABORTED,
  WASI_ECONNRESET,
  WASI_ENOTCONN,
  WASI_EPIPE,
])
const INITIAL_TIMESTAMP_MS = 100
const BINDING_UNAVAILABLE_ERR = "GPU binding or frame unavailable"
const BINDING_REVOKED_ERR = "GPU binding revoked"
const COMPOSITOR_CLOSED_ERR = "Wayland compositor closed"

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

export interface PresentedFrameInfo {
  readonly frameNumber: number
  readonly width: number
  readonly height: number
  readonly resizeGeneration: number
}

export interface ClipboardSelectionInfo {
  readonly sourceId: number
  readonly mimeTypes: readonly string[]
}

interface Waiter<T> {
  readonly resolve: (value: T) => void
  readonly reject: (error: unknown) => void
}

interface DeferredRevocation {
  readonly client: DisplayGpuClient
  readonly error: unknown
}

type SocketReply = Extract<LocalSocketEvent, { op: typeof SOCKET_OP.REPLY }>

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
  activeGpuClient: DisplayGpuClient | null
  closeSent: boolean
  pendingBufferId: number
  pendingFrameCallbacks: number[]
  initialConfigured: boolean
  nextResizeGen: number
  pendingResizeSerial: number
  frameCount: number
  readonly publishedFrames: Map<number, PresentedFrameInfo>
  readonly frameWaiters: Map<number, Waiter<PresentedFrameInfo>>
}

interface RedeemedBuffer {
  readonly bufferId: number
  readonly slot: WindowSlot
  readonly ticket: number
  readonly width: number
  readonly height: number
  readonly binding: DisplayGpuBinding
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
  waitForClipboardSelection(): Promise<ClipboardSelectionInfo>
  sendClipboardClosedReader(mimeType: string): Promise<void>
  readClipboardSelection(mimeType: string): Promise<string>
  raceFatal<T>(promise: Promise<T>): Promise<T>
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

interface CompositorState {
  readonly listener: RuntimeLocalListener
  readonly keymapHandle: string
  readonly keymapSize: number
  readonly waitGpuClient: () => Promise<DisplayGpuClient>
  readonly createDisplaySurface: CompositorOptions["createDisplaySurface"]
  reqId: number
  activeClient: number
  recvBuf: Uint8Array
  nextSerial: number
  nextSlotIndex: number
  nextTimestamp: number
  pointerId: number
  keyboardId: number
  pointerFocusSurfaceId: number
  keyboardFocusSurfaceId: number
  selectionSourceId: number
  closing: boolean
  fatalError: unknown
  readonly objects: Map<number, ObjKind>
  readonly dataSourceMimes: Map<number, Set<string>>
  readonly selectionWaiters: Set<Waiter<ClipboardSelectionInfo>>
  readonly slotsByIndex: Map<number, WindowSlot>
  readonly slotsByWlSurface: Map<number, WindowSlot>
  readonly slotsByXdgSurface: Map<number, WindowSlot>
  readonly slotsByToplevel: Map<number, WindowSlot>
  readonly slotsByGpuSurface: Map<number, WindowSlot>
  readonly slotsByFracScale: Map<number, WindowSlot>
  readonly buffers: Map<number, RedeemedBuffer>
  readonly windowWaiters: Map<number, Waiter<HTMLCanvasElement>>
  readonly fatalWaiters: Set<Waiter<never>>
  readonly pendingReplies: Map<number, (ev: SocketReply) => void>
  readonly pendingDisposals: Set<Promise<void>>
  readonly pendingTeardownRevocations: DeferredRevocation[]
  readonly recvLoops: Set<Promise<void>>
  pumpChain: Promise<void>
  sendChain: Promise<void>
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

function isTeardownBindingError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  return error.message === BINDING_UNAVAILABLE_ERR || error.message === BINDING_REVOKED_ERR
}

function isPeerDisconnectErrno(errno: number): boolean {
  return PEER_DISCONNECT_ERRNOS.has(errno)
}

function isExpectedClientDisconnect(state: CompositorState): boolean {
  let sawCloseSent = false
  for (const slot of state.slotsByIndex.values()) {
    if (slot.closeSent) sawCloseSent = true
    if (slot.xdgToplevelId !== NO_OBJECT_ID && !slot.closeSent) return false
  }
  return sawCloseSent
}

function rejectSlotFrameWaiters(slot: WindowSlot, error: unknown): void {
  for (const [seq, waiter] of slot.frameWaiters) {
    slot.frameWaiters.delete(seq)
    waiter.reject(error)
  }
}

function rejectAllWaiters(state: CompositorState, error: unknown): void {
  for (const waiter of state.fatalWaiters) {
    state.fatalWaiters.delete(waiter)
    waiter.reject(error)
  }
  for (const [slotIndex, waiter] of state.windowWaiters) {
    state.windowWaiters.delete(slotIndex)
    waiter.reject(error)
  }
  for (const waiter of state.selectionWaiters) {
    state.selectionWaiters.delete(waiter)
    waiter.reject(error)
  }
  for (const slot of state.slotsByIndex.values()) {
    rejectSlotFrameWaiters(slot, error)
  }
}

function recordFatalError(state: CompositorState, error: unknown): void {
  if (state.fatalError === null) state.fatalError = error
  rejectAllWaiters(state, error)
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

function disposeSlotBinding(
  state: CompositorState,
  slot: WindowSlot,
  allowTeardownRevoke: boolean,
): Promise<void> {
  const old = slot.activeBinding
  const client = slot.activeGpuClient
  if (!old) return Promise.resolve()
  slot.activeBinding = null
  slot.activeGpuClient = null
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

function recordSendError(state: CompositorState, error: unknown): void {
  if (!state.closing) recordFatalError(state, error)
}

async function performSendBytes(
  state: CompositorState,
  client: number,
  bytes: Uint8Array,
  handles?: readonly string[],
): Promise<void> {
  if (state.activeClient !== client || state.closing) return
  const msg: Record<string, unknown> = { op: SOCKET_OP.SEND, client, data: bytes }
  if (handles && handles.length > 0) {
    msg.handles = handles
  }
  const reply = await socketRpc(state, msg)
  if (reply.errno === 0 || state.closing) return
  if (isExpectedClientDisconnect(state) && isPeerDisconnectErrno(reply.errno)) return
  throw new Error(`Wayland socket send failed with errno ${reply.errno}`)
}

function sendBytes(state: CompositorState, bytes: Uint8Array, handles?: readonly string[]): void {
  const client = state.activeClient
  if (client === NO_ACTIVE_CLIENT || state.closing) return
  state.sendChain = state.sendChain
    .then(() => performSendBytes(state, client, bytes, handles))
    .catch((error: unknown) => recordSendError(state, error))
}

function sendBytesAndAwait(
  state: CompositorState,
  bytes: Uint8Array,
  handles?: readonly string[],
): Promise<void> {
  const client = state.activeClient
  if (client === NO_ACTIVE_CLIENT || state.closing) {
    return Promise.reject(new Error(COMPOSITOR_CLOSED_ERR))
  }
  const pending = state.sendChain.then(() => performSendBytes(state, client, bytes, handles))
  state.sendChain = pending.catch((error: unknown) => recordSendError(state, error))
  return pending
}

function sendDeleteId(state: CompositorState, objectId: number): void {
  sendBytes(state, encodeMessage(WL.DISPLAY_ID, WL.DISPLAY_EVENT_DELETE_ID, u32Words([objectId])))
}

async function performSendClose(
  state: CompositorState,
  slot: WindowSlot,
  client: number,
  bytes: Uint8Array,
): Promise<void> {
  if (state.activeClient !== client || state.closing) return
  const reply = await socketRpc(state, { op: SOCKET_OP.SEND, client, data: bytes })
  if (reply.errno === 0) {
    slot.closeSent = true
    return
  }
  if (!state.closing) {
    throw new Error(
      `Wayland close event send failed for slot ${slot.slotIndex} with errno ${reply.errno}`,
    )
  }
}

function sendCloseEvent(state: CompositorState, slotIndex: number): void {
  const slot = state.slotsByIndex.get(slotIndex)
  if (!slot || slot.xdgToplevelId === NO_OBJECT_ID) return
  const client = state.activeClient
  if (client === NO_ACTIVE_CLIENT || state.closing) return
  const bytes = encodeMessage(slot.xdgToplevelId, WL.XDG_TOPLEVEL_EVENT_CLOSE, new Uint8Array(0))
  state.sendChain = state.sendChain
    .then(() => performSendClose(state, slot, client, bytes))
    .catch((error: unknown) => recordSendError(state, error))
}

function sendConfigure(
  state: CompositorState,
  slot: WindowSlot,
  width: number,
  height: number,
  isResize: boolean,
): void {
  if (slot.xdgToplevelId === NO_OBJECT_ID || slot.xdgSurfaceId === NO_OBJECT_ID) return
  const serial = state.nextSerial++
  if (isResize) {
    slot.pendingResizeSerial = serial
  }
  sendBytes(
    state,
    encodeMessage(
      slot.xdgToplevelId,
      WL.XDG_TOPLEVEL_EVENT_CONFIGURE,
      u32Words([width, height, 0]),
    ),
  )
  sendBytes(
    state,
    encodeMessage(slot.xdgSurfaceId, WL.XDG_SURFACE_EVENT_CONFIGURE, u32Words([serial])),
  )
}

function ensureWindowSlot(state: CompositorState, wlSurfaceId: number): WindowSlot {
  const existing = state.slotsByWlSurface.get(wlSurfaceId)
  if (existing) return existing
  const slotIndex = state.nextSlotIndex++
  const created = state.createDisplaySurface(slotIndex)
  const slot: WindowSlot = {
    slotIndex,
    wlSurfaceId,
    displaySurface: created.surface,
    canvas: created.canvas,
    xdgSurfaceId: NO_OBJECT_ID,
    xdgToplevelId: NO_OBJECT_ID,
    gpuSurfaceId: NO_OBJECT_ID,
    fracScaleId: NO_OBJECT_ID,
    title: "",
    activeBinding: null,
    activeGpuClient: null,
    closeSent: false,
    pendingBufferId: NO_OBJECT_ID,
    pendingFrameCallbacks: [],
    initialConfigured: false,
    nextResizeGen: INITIAL_RESIZE_GEN,
    pendingResizeSerial: NO_SERIAL,
    frameCount: 0,
    publishedFrames: new Map(),
    frameWaiters: new Map(),
  }
  state.slotsByIndex.set(slotIndex, slot)
  state.slotsByWlSurface.set(wlSurfaceId, slot)
  return slot
}

function handleDisplayReq(state: CompositorState, opcode: number, dv: DataView): void {
  if (opcode === WL.DISPLAY_SYNC) {
    const cbId = dv.getUint32(8, true)
    sendBytes(state, encodeMessage(cbId, WL.CALLBACK_EVENT_DONE, u32Words([0])))
    sendDeleteId(state, cbId)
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
  sendBytes(state, encodeRegistryGlobal(regId, WL.GLOBAL_OUTPUT, WL_IFACE.OUTPUT, WL_OUTPUT_VER))
  sendBytes(state, encodeRegistryGlobal(regId, WL.GLOBAL_SEAT, WL_IFACE.SEAT, WL_SEAT_VER))
  sendBytes(
    state,
    encodeRegistryGlobal(
      regId,
      WL.GLOBAL_FRACTIONAL_SCALE,
      WL_IFACE.FRACTIONAL_SCALE,
      WL_SINGLE_VER,
    ),
  )
  sendBytes(
    state,
    encodeRegistryGlobal(
      regId,
      WL.GLOBAL_DATA_DEVICE_MANAGER,
      WL_IFACE.DATA_DEVICE_MANAGER,
      WL_DATA_DEVICE_MANAGER_VER,
    ),
  )
}

function sendOutputInitialEvents(state: CompositorState, outputId: number): void {
  const geom = concatBytes([
    u32Words([0, 0, WL.OUTPUT_PHYS_W_MM, WL.OUTPUT_PHYS_H_MM, 0]),
    encodeWlString("Waffle"),
    encodeWlString("Virtual Display"),
    u32Words([0]),
  ])
  sendBytes(state, encodeMessage(outputId, WL.OUTPUT_EVENT_GEOMETRY, geom))
  sendBytes(
    state,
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
  sendBytes(state, encodeMessage(outputId, WL.OUTPUT_EVENT_SCALE, u32Words([1])))
  sendBytes(state, encodeMessage(outputId, WL.OUTPUT_EVENT_DONE, new Uint8Array(0)))
}

function handleRegistryBind(state: CompositorState, dv: DataView, u8: Uint8Array): void {
  const { text, next } = readWlString(dv, u8, 12)
  const newId = dv.getUint32(next + 4, true)
  if (text === WL_IFACE.COMPOSITOR) {
    state.objects.set(newId, OBJ_KIND.COMPOSITOR)
    return
  }
  if (text === WL_IFACE.XDG_WM_BASE) {
    state.objects.set(newId, OBJ_KIND.XDG_WM_BASE)
    return
  }
  if (text === WL_IFACE.WEBGPU_MANAGER) {
    state.objects.set(newId, OBJ_KIND.GPU_MANAGER)
    return
  }
  if (text === WL_IFACE.OUTPUT) {
    state.objects.set(newId, OBJ_KIND.WL_OUTPUT)
    sendOutputInitialEvents(state, newId)
    return
  }
  if (text === WL_IFACE.SEAT) {
    state.objects.set(newId, OBJ_KIND.WL_SEAT)
    sendBytes(
      state,
      encodeMessage(
        newId,
        WL.SEAT_EVENT_CAPABILITIES,
        u32Words([WL.SEAT_CAP_POINTER_AND_KEYBOARD]),
      ),
    )
    sendBytes(state, encodeMessage(newId, WL.SEAT_EVENT_NAME, encodeWlString("seat0")))
    return
  }
  if (text === WL_IFACE.FRACTIONAL_SCALE) {
    state.objects.set(newId, OBJ_KIND.FRAC_MANAGER)
    return
  }
  if (text === WL_IFACE.DATA_DEVICE_MANAGER) {
    state.objects.set(newId, OBJ_KIND.DATA_DEVICE_MANAGER)
  }
}

function handleSeatReq(
  state: CompositorState,
  objectId: number,
  opcode: number,
  dv: DataView,
): void {
  if (opcode === WL.SEAT_GET_POINTER) {
    state.pointerId = dv.getUint32(8, true)
    state.objects.set(state.pointerId, OBJ_KIND.WL_POINTER)
    return
  }
  if (opcode === WL.SEAT_GET_KEYBOARD) {
    state.keyboardId = dv.getUint32(8, true)
    state.objects.set(state.keyboardId, OBJ_KIND.WL_KEYBOARD)
    sendBytes(
      state,
      encodeMessage(
        state.keyboardId,
        WL.KEYBOARD_EVENT_KEYMAP,
        u32Words([WL.KEYBOARD_KEYMAP_XKB_V1, state.keymapSize]),
      ),
      [state.keymapHandle],
    )
    sendBytes(
      state,
      encodeMessage(
        state.keyboardId,
        WL.KEYBOARD_EVENT_REPEAT_INFO,
        u32Words([WL.KEY_REPEAT_RATE, WL.KEY_REPEAT_DELAY_MS]),
      ),
    )
    return
  }
  if (opcode === WL.SEAT_RELEASE) {
    state.objects.delete(objectId)
    sendDeleteId(state, objectId)
  }
}

async function handleGpuGetSurface(
  state: CompositorState,
  newId: number,
  wlSurfaceId: number,
): Promise<void> {
  const slot = ensureWindowSlot(state, wlSurfaceId)
  state.objects.set(newId, OBJ_KIND.GPU_SURFACE)
  state.slotsByGpuSurface.set(newId, slot)
  slot.gpuSurfaceId = newId
  await disposeSlotBinding(state, slot, false)
  const gpuClient = await state.waitGpuClient()
  flushLiveClientRevocations(state, gpuClient)
  const binding = await gpuClient.bind(slot.displaySurface, slot.nextResizeGen++)
  slot.activeBinding = binding
  slot.activeGpuClient = gpuClient
  sendBytes(
    state,
    encodeMessage(newId, WL.GPU_SURF_EVENT_BOUND, u32Words([binding.id, binding.resizeGeneration])),
  )
}

function finishFrameCallbacks(state: CompositorState, callbacks: readonly number[]): void {
  for (const cbId of callbacks) {
    sendBytes(state, encodeMessage(cbId, WL.CALLBACK_EVENT_DONE, u32Words([state.nextTimestamp++])))
    sendDeleteId(state, cbId)
  }
}

async function handleSurfaceCommit(state: CompositorState, wlSurfaceId: number): Promise<void> {
  const slot = state.slotsByWlSurface.get(wlSurfaceId)
  if (!slot) return
  if (!slot.initialConfigured && slot.xdgToplevelId !== NO_OBJECT_ID) {
    slot.initialConfigured = true
    sendConfigure(state, slot, 0, 0, false)
    return
  }
  const callbacks = slot.pendingFrameCallbacks.splice(0)
  if (slot.pendingBufferId === NO_OBJECT_ID) {
    finishFrameCallbacks(state, callbacks)
    return
  }
  const buf = state.buffers.get(slot.pendingBufferId)
  slot.pendingBufferId = NO_OBJECT_ID
  if (!buf) return
  if (slot.activeGpuClient) flushLiveClientRevocations(state, slot.activeGpuClient)
  await buf.binding.commit(buf.ticket)
  sendBytes(state, encodeMessage(buf.bufferId, WL.BUFFER_EVENT_RELEASE, new Uint8Array(0)))
  finishFrameCallbacks(state, callbacks)

  slot.frameCount += 1
  const info: PresentedFrameInfo = {
    frameNumber: slot.frameCount,
    width: buf.width,
    height: buf.height,
    resizeGeneration: buf.binding.resizeGeneration,
  }
  slot.publishedFrames.set(slot.frameCount, info)
  const waiter = slot.frameWaiters.get(slot.frameCount)
  if (!waiter) return
  slot.frameWaiters.delete(slot.frameCount)
  waiter.resolve(info)
}

async function handleAckConfigure(
  state: CompositorState,
  xdgSurfaceId: number,
  serial: number,
): Promise<void> {
  const slot = state.slotsByXdgSurface.get(xdgSurfaceId)
  if (!slot || slot.pendingResizeSerial === NO_SERIAL || serial !== slot.pendingResizeSerial) return
  slot.pendingResizeSerial = NO_SERIAL
  if (slot.gpuSurfaceId !== NO_OBJECT_ID) {
    sendBytes(
      state,
      encodeMessage(slot.gpuSurfaceId, WL.GPU_SURF_EVENT_REVOKED, u32Words([WL.REVOKE_RESIZED])),
    )
  }
  await disposeSlotBinding(state, slot, false)
}

async function handleGpuSurfaceReq(
  state: CompositorState,
  objectId: number,
  opcode: number,
  dv: DataView,
): Promise<void> {
  const slot = state.slotsByGpuSurface.get(objectId)
  if (opcode === WL.GPU_SURF_DESTROY) {
    state.objects.delete(objectId)
    state.slotsByGpuSurface.delete(objectId)
    if (slot && slot.gpuSurfaceId === objectId) {
      slot.gpuSurfaceId = NO_OBJECT_ID
      /* Guest surface destroy can race runtime_gpu.close() during clean process teardown. */
      await disposeSlotBinding(state, slot, true)
    }
    sendDeleteId(state, objectId)
    return
  }
  if (!slot || !slot.activeBinding) return
  if (opcode === WL.GPU_SURF_REDEEM_TICKET) {
    const bufferId = dv.getUint32(8, true)
    const ticket = dv.getUint32(12, true)
    const width = dv.getUint32(20, true)
    const height = dv.getUint32(24, true)
    state.objects.set(bufferId, OBJ_KIND.WL_BUFFER)
    state.buffers.set(bufferId, {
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

async function handleSurfaceReq(
  state: CompositorState,
  objectId: number,
  opcode: number,
  dv: DataView,
): Promise<void> {
  const slot = state.slotsByWlSurface.get(objectId)
  if (opcode === WL.SURFACE_ATTACH && slot) {
    slot.pendingBufferId = dv.getUint32(8, true)
    return
  }
  if (opcode === WL.SURFACE_FRAME && slot) {
    slot.pendingFrameCallbacks.push(dv.getUint32(8, true))
    return
  }
  if (opcode === WL.SURFACE_COMMIT) {
    await handleSurfaceCommit(state, objectId)
    return
  }
  if (opcode !== WL.SURFACE_DESTROY) return
  state.objects.delete(objectId)
  if (state.pointerFocusSurfaceId === objectId) state.pointerFocusSurfaceId = NO_OBJECT_ID
  if (state.keyboardFocusSurfaceId === objectId) state.keyboardFocusSurfaceId = NO_OBJECT_ID
  if (slot) {
    state.slotsByWlSurface.delete(objectId)
    await disposeSlotBinding(state, slot, true)
  }
  sendDeleteId(state, objectId)
}

async function handleXdgSurfaceReq(
  state: CompositorState,
  objectId: number,
  opcode: number,
  dv: DataView,
): Promise<void> {
  const slot = state.slotsByXdgSurface.get(objectId)
  if (opcode === WL.XDG_SURFACE_GET_TOPLEVEL && slot) {
    const toplevelId = dv.getUint32(8, true)
    slot.xdgToplevelId = toplevelId
    state.objects.set(toplevelId, OBJ_KIND.XDG_TOPLEVEL)
    state.slotsByToplevel.set(toplevelId, slot)
    const waiter = state.windowWaiters.get(slot.slotIndex)
    if (waiter) {
      state.windowWaiters.delete(slot.slotIndex)
      waiter.resolve(slot.canvas)
    }
    return
  }
  if (opcode === WL.XDG_SURFACE_ACK_CONFIGURE) {
    await handleAckConfigure(state, objectId, dv.getUint32(8, true))
    return
  }
  if (opcode === WL.XDG_SURFACE_DESTROY) {
    state.objects.delete(objectId)
    state.slotsByXdgSurface.delete(objectId)
    if (slot) slot.xdgSurfaceId = NO_OBJECT_ID
    sendDeleteId(state, objectId)
  }
}

function handleToplevelReq(
  state: CompositorState,
  objectId: number,
  opcode: number,
  dv: DataView,
  msgBytes: Uint8Array,
): void {
  const slot = state.slotsByToplevel.get(objectId)
  if (opcode === WL.XDG_TOPLEVEL_SET_TITLE && slot) {
    slot.title = readWlString(dv, msgBytes, 8).text
    return
  }
  if (opcode === WL.XDG_TOPLEVEL_DESTROY) {
    state.objects.delete(objectId)
    state.slotsByToplevel.delete(objectId)
    if (slot) slot.xdgToplevelId = NO_OBJECT_ID
    sendDeleteId(state, objectId)
  }
}

function handleFracManagerReq(
  state: CompositorState,
  objectId: number,
  opcode: number,
  dv: DataView,
): void {
  if (opcode === WL.FRAC_MGR_GET_SCALE) {
    const scaleId = dv.getUint32(8, true)
    const wlSurfId = dv.getUint32(12, true)
    const slot = ensureWindowSlot(state, wlSurfId)
    slot.fracScaleId = scaleId
    state.objects.set(scaleId, OBJ_KIND.FRAC_SCALE)
    state.slotsByFracScale.set(scaleId, slot)
    return
  }
  if (opcode === WL.FRAC_MGR_DESTROY) {
    state.objects.delete(objectId)
    sendDeleteId(state, objectId)
  }
}

async function handleGpuManagerReq(
  state: CompositorState,
  objectId: number,
  opcode: number,
  dv: DataView,
): Promise<void> {
  if (opcode === WL.GPU_MGR_GET_SURFACE) {
    await handleGpuGetSurface(state, dv.getUint32(8, true), dv.getUint32(12, true))
    return
  }
  if (opcode === WL.GPU_MGR_DESTROY) {
    state.objects.delete(objectId)
    sendDeleteId(state, objectId)
  }
}

function handleReleaseReq(
  state: CompositorState,
  kind: ObjKind,
  objectId: number,
  opcode: number,
): boolean {
  if (kind === OBJ_KIND.WL_POINTER && opcode === WL.POINTER_RELEASE) {
    state.objects.delete(objectId)
    if (state.pointerId === objectId) state.pointerId = NO_OBJECT_ID
    sendDeleteId(state, objectId)
    return true
  }
  if (kind === OBJ_KIND.WL_KEYBOARD && opcode === WL.KEYBOARD_RELEASE) {
    state.objects.delete(objectId)
    if (state.keyboardId === objectId) state.keyboardId = NO_OBJECT_ID
    sendDeleteId(state, objectId)
    return true
  }
  if (kind === OBJ_KIND.FRAC_SCALE && opcode === WL.FRAC_SCALE_DESTROY) {
    const slot = state.slotsByFracScale.get(objectId)
    if (slot && slot.fracScaleId === objectId) slot.fracScaleId = NO_OBJECT_ID
    state.slotsByFracScale.delete(objectId)
    state.objects.delete(objectId)
    sendDeleteId(state, objectId)
    return true
  }
  if (kind === OBJ_KIND.WL_BUFFER && opcode === WL.BUFFER_DESTROY) {
    state.buffers.delete(objectId)
    state.objects.delete(objectId)
    sendDeleteId(state, objectId)
    return true
  }
  return false
}

function handleXdgWmBaseReq(state: CompositorState, opcode: number, dv: DataView): void {
  if (opcode !== WL.XDG_WM_BASE_GET_SURFACE) return
  const xdgSurfId = dv.getUint32(8, true)
  const slot = ensureWindowSlot(state, dv.getUint32(12, true))
  slot.xdgSurfaceId = xdgSurfId
  state.objects.set(xdgSurfId, OBJ_KIND.XDG_SURFACE)
  state.slotsByXdgSurface.set(xdgSurfId, slot)
}

function handleDataDeviceManagerReq(
  state: CompositorState,
  objectId: number,
  opcode: number,
  dv: DataView,
): void {
  if (opcode === WL.DATA_DEVICE_MGR_CREATE_DATA_SOURCE) {
    const sourceId = dv.getUint32(8, true)
    state.objects.set(sourceId, OBJ_KIND.DATA_SOURCE)
    state.dataSourceMimes.set(sourceId, new Set())
    return
  }
  if (opcode === WL.DATA_DEVICE_MGR_GET_DATA_DEVICE) {
    state.objects.set(dv.getUint32(8, true), OBJ_KIND.DATA_DEVICE)
    return
  }
  if (opcode === WL.DATA_DEVICE_MGR_RELEASE) {
    state.objects.delete(objectId)
    sendDeleteId(state, objectId)
  }
}

function handleDataDeviceReq(
  state: CompositorState,
  objectId: number,
  opcode: number,
  dv: DataView,
): void {
  if (opcode === WL.DATA_DEVICE_SET_SELECTION) {
    const sourceId = dv.getUint32(8, true)
    state.selectionSourceId = sourceId
    if (sourceId === NO_OBJECT_ID) return
    const info: ClipboardSelectionInfo = {
      sourceId,
      mimeTypes: Array.from(state.dataSourceMimes.get(sourceId) ?? []),
    }
    for (const waiter of state.selectionWaiters) {
      state.selectionWaiters.delete(waiter)
      waiter.resolve(info)
    }
    return
  }
  if (opcode === WL.DATA_DEVICE_RELEASE) {
    state.objects.delete(objectId)
    sendDeleteId(state, objectId)
  }
}

function handleDataSourceReq(
  state: CompositorState,
  objectId: number,
  opcode: number,
  dv: DataView,
  msgBytes: Uint8Array,
): void {
  if (opcode === WL.DATA_SOURCE_OFFER) {
    const { text } = readWlString(dv, msgBytes, 8)
    state.dataSourceMimes.get(objectId)?.add(text)
    return
  }
  if (opcode === WL.DATA_SOURCE_DESTROY) {
    state.objects.delete(objectId)
    state.dataSourceMimes.delete(objectId)
    if (state.selectionSourceId === objectId) state.selectionSourceId = NO_OBJECT_ID
    sendDeleteId(state, objectId)
  }
}

async function sendClipboardClosedReader(state: CompositorState, mimeType: string): Promise<void> {
  const sourceId = state.selectionSourceId
  if (sourceId === NO_OBJECT_ID) {
    throw new Error("No active Wayland clipboard selection source")
  }
  const pipe = await state.listener.createPipe()
  let readReleased = false
  try {
    await state.listener.release(pipe.read)
    readReleased = true
    const msg = encodeMessage(sourceId, WL.DATA_SOURCE_EVENT_SEND, encodeWlString(mimeType))
    await sendBytesAndAwait(state, msg, [pipe.write])
  } finally {
    if (!readReleased) await state.listener.release(pipe.read).catch(() => {})
    await state.listener.release(pipe.write).catch(() => {})
  }
}

async function readPipeToString(
  listener: RuntimeLocalListener,
  readHandle: string,
): Promise<string> {
  const chunks: Uint8Array[] = []
  while (true) {
    const chunk = await listener.readPipe(readHandle, CLIPBOARD_READ_CHUNK_BYTES)
    if (chunk.byteLength === 0) break
    chunks.push(chunk)
  }
  return new TextDecoder().decode(concatBytes(chunks))
}

async function readClipboardSelection(state: CompositorState, mimeType: string): Promise<string> {
  const sourceId = state.selectionSourceId
  if (sourceId === NO_OBJECT_ID) {
    throw new Error("No active Wayland clipboard selection source")
  }
  const pipe = await state.listener.createPipe()
  let writeReleased = false
  try {
    const msg = encodeMessage(sourceId, WL.DATA_SOURCE_EVENT_SEND, encodeWlString(mimeType))
    await sendBytesAndAwait(state, msg, [pipe.write])
    await state.listener.release(pipe.write)
    writeReleased = true
    return await readPipeToString(state.listener, pipe.read)
  } finally {
    if (!writeReleased) await state.listener.release(pipe.write).catch(() => {})
    await state.listener.release(pipe.read).catch(() => {})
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
  if (!kind) return
  if (handleReleaseReq(state, kind, objectId, opcode)) return
  switch (kind) {
    case OBJ_KIND.DISPLAY:
      handleDisplayReq(state, opcode, dv)
      return
    case OBJ_KIND.REGISTRY:
      if (opcode === WL.REGISTRY_BIND) handleRegistryBind(state, dv, msgBytes)
      return
    case OBJ_KIND.COMPOSITOR:
      if (opcode === WL.COMPOSITOR_CREATE_SURFACE) {
        state.objects.set(dv.getUint32(8, true), OBJ_KIND.WL_SURFACE)
      }
      return
    case OBJ_KIND.XDG_WM_BASE:
      handleXdgWmBaseReq(state, opcode, dv)
      return
    case OBJ_KIND.XDG_SURFACE:
      await handleXdgSurfaceReq(state, objectId, opcode, dv)
      return
    case OBJ_KIND.XDG_TOPLEVEL:
      handleToplevelReq(state, objectId, opcode, dv, msgBytes)
      return
    case OBJ_KIND.WL_SURFACE:
      await handleSurfaceReq(state, objectId, opcode, dv)
      return
    case OBJ_KIND.WL_SEAT:
      handleSeatReq(state, objectId, opcode, dv)
      return
    case OBJ_KIND.FRAC_MANAGER:
      handleFracManagerReq(state, objectId, opcode, dv)
      return
    case OBJ_KIND.GPU_MANAGER:
      await handleGpuManagerReq(state, objectId, opcode, dv)
      return
    case OBJ_KIND.GPU_SURFACE:
      await handleGpuSurfaceReq(state, objectId, opcode, dv)
      return
    case OBJ_KIND.DATA_DEVICE_MANAGER:
      handleDataDeviceManagerReq(state, objectId, opcode, dv)
      return
    case OBJ_KIND.DATA_DEVICE:
      handleDataDeviceReq(state, objectId, opcode, dv)
      return
    case OBJ_KIND.DATA_SOURCE:
      handleDataSourceReq(state, objectId, opcode, dv, msgBytes)
      return
    case OBJ_KIND.WL_OUTPUT:
    case OBJ_KIND.WL_POINTER:
    case OBJ_KIND.WL_KEYBOARD:
    case OBJ_KIND.FRAC_SCALE:
    case OBJ_KIND.WL_BUFFER:
      return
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

async function runRecvLoop(state: CompositorState, client: number): Promise<void> {
  while (state.activeClient === client && !state.closing) {
    const reply = await socketRpc(state, {
      op: SOCKET_OP.RECEIVE,
      client,
      length: WL_RECV_CHUNK_BYTES,
      capacity: 0,
    })
    if (state.closing) break
    if (isExpectedClientDisconnect(state) && isPeerDisconnectErrno(reply.errno)) break
    if (reply.errno !== 0) {
      throw new Error(`Wayland socket receive failed with errno ${reply.errno}`)
    }
    if (!reply.data || reply.data.byteLength === 0) break
    state.recvBuf = concatBytes([state.recvBuf, reply.data])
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

function ensurePointerFocus(state: CompositorState, slot: WindowSlot, x: number, y: number): void {
  if (state.pointerId === NO_OBJECT_ID) return
  if (state.pointerFocusSurfaceId === slot.wlSurfaceId) return
  if (state.pointerFocusSurfaceId !== NO_OBJECT_ID) {
    sendBytes(
      state,
      encodeMessage(
        state.pointerId,
        WL.POINTER_EVENT_LEAVE,
        u32Words([state.nextSerial++, state.pointerFocusSurfaceId]),
      ),
    )
    sendBytes(state, encodeMessage(state.pointerId, WL.POINTER_EVENT_FRAME, new Uint8Array(0)))
  }
  state.pointerFocusSurfaceId = slot.wlSurfaceId
  sendBytes(
    state,
    encodeMessage(
      state.pointerId,
      WL.POINTER_EVENT_ENTER,
      u32Words([state.nextSerial++, slot.wlSurfaceId, wlFixed(x), wlFixed(y)]),
    ),
  )
  sendBytes(state, encodeMessage(state.pointerId, WL.POINTER_EVENT_FRAME, new Uint8Array(0)))
}

function ensureKeyboardFocus(state: CompositorState, slot: WindowSlot): void {
  if (state.keyboardId === NO_OBJECT_ID) return
  if (state.keyboardFocusSurfaceId === slot.wlSurfaceId) return
  if (state.keyboardFocusSurfaceId !== NO_OBJECT_ID) {
    sendBytes(
      state,
      encodeMessage(
        state.keyboardId,
        WL.KEYBOARD_EVENT_LEAVE,
        u32Words([state.nextSerial++, state.keyboardFocusSurfaceId]),
      ),
    )
  }
  state.keyboardFocusSurfaceId = slot.wlSurfaceId
  sendBytes(
    state,
    encodeMessage(
      state.keyboardId,
      WL.KEYBOARD_EVENT_ENTER,
      u32Words([state.nextSerial++, slot.wlSurfaceId, 0]),
    ),
  )
  sendBytes(
    state,
    encodeMessage(
      state.keyboardId,
      WL.KEYBOARD_EVENT_MODIFIERS,
      u32Words([state.nextSerial++, 0, 0, 0, 0]),
    ),
  )
}

function sendPointerStep(state: CompositorState, x: number, y: number): void {
  sendBytes(
    state,
    encodeMessage(
      state.pointerId,
      WL.POINTER_EVENT_MOTION,
      u32Words([state.nextTimestamp++, wlFixed(x), wlFixed(y)]),
    ),
  )
  sendBytes(state, encodeMessage(state.pointerId, WL.POINTER_EVENT_FRAME, new Uint8Array(0)))
}

function sendPointerButton(state: CompositorState, buttonState: number): void {
  sendBytes(
    state,
    encodeMessage(
      state.pointerId,
      WL.POINTER_EVENT_BUTTON,
      u32Words([state.nextSerial++, state.nextTimestamp++, WL.BTN_LEFT, buttonState]),
    ),
  )
  sendBytes(state, encodeMessage(state.pointerId, WL.POINTER_EVENT_FRAME, new Uint8Array(0)))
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

function disposeAllSlotBindings(state: CompositorState): Promise<void>[] {
  return Array.from(state.slotsByIndex.values(), (slot) => disposeSlotBinding(state, slot, true))
}

function flushRemainingTeardownRevocations(state: CompositorState): void {
  for (const entry of state.pendingTeardownRevocations) {
    if (entry.client.signal.aborted) continue
    recordFatalError(state, entry.error)
  }
  state.pendingTeardownRevocations.length = 0
}

async function closeCompositor(state: CompositorState): Promise<void> {
  const initialDisposals = disposeAllSlotBindings(state)
  state.closing = true
  state.activeClient = NO_ACTIVE_CLIENT
  for (const [id, resolve] of state.pendingReplies) {
    state.pendingReplies.delete(id)
    resolve({ op: SOCKET_OP.REPLY, id, errno: DISCONNECTED_ERRNO })
  }
  rejectAllWaiters(state, state.fatalError ?? new Error(COMPOSITOR_CLOSED_ERR))
  await state.listener.close()
  const inFlight: Promise<unknown>[] = initialDisposals.concat(
    Array.from(state.recvLoops),
    [state.pumpChain, state.sendChain],
    Array.from(state.pendingDisposals),
  )
  await collectSettledErrors(state, inFlight)
  const lateDisposals = disposeAllSlotBindings(state)
  await collectSettledErrors(state, lateDisposals.concat(Array.from(state.pendingDisposals)))
  flushRemainingTeardownRevocations(state)
  if (state.fatalError === null) return
  const err = state.fatalError
  state.fatalError = null
  throw err
}

function raceCompositorFatal<T>(state: CompositorState, promise: Promise<T>): Promise<T> {
  if (state.fatalError !== null) return Promise.reject(state.fatalError)
  let waiter!: Waiter<never>
  const fatal = new Promise<never>((resolve, reject) => {
    waiter = { resolve, reject }
    state.fatalWaiters.add(waiter)
  })
  return Promise.race([promise, fatal]).finally(() => {
    state.fatalWaiters.delete(waiter)
  })
}

export function startMultiWindowWaylandCompositor(
  options: CompositorOptions,
): MultiWindowWaylandCompositor {
  const state: CompositorState = {
    listener: options.listener,
    keymapHandle: options.keymapHandle,
    keymapSize: options.keymapSize,
    waitGpuClient: options.waitGpuClient,
    createDisplaySurface: options.createDisplaySurface,
    reqId: 1,
    activeClient: NO_ACTIVE_CLIENT,
    recvBuf: new Uint8Array(0),
    nextSerial: 1,
    nextSlotIndex: 1,
    nextTimestamp: INITIAL_TIMESTAMP_MS,
    pointerId: NO_OBJECT_ID,
    keyboardId: NO_OBJECT_ID,
    pointerFocusSurfaceId: NO_OBJECT_ID,
    keyboardFocusSurfaceId: NO_OBJECT_ID,
    selectionSourceId: NO_OBJECT_ID,
    closing: false,
    fatalError: null,
    objects: new Map<number, ObjKind>([[WL.DISPLAY_ID, OBJ_KIND.DISPLAY]]),
    dataSourceMimes: new Map(),
    selectionWaiters: new Set(),
    slotsByIndex: new Map(),
    slotsByWlSurface: new Map(),
    slotsByXdgSurface: new Map(),
    slotsByToplevel: new Map(),
    slotsByGpuSurface: new Map(),
    slotsByFracScale: new Map(),
    buffers: new Map(),
    windowWaiters: new Map(),
    fatalWaiters: new Set(),
    pendingReplies: new Map(),
    pendingDisposals: new Set(),
    pendingTeardownRevocations: [],
    recvLoops: new Set(),
    pumpChain: Promise.resolve(),
    sendChain: Promise.resolve(),
  }

  options.listener.port.onmessage = ({ data }: MessageEvent<LocalSocketEvent>) => {
    if (data.op === SOCKET_OP.ACCEPTED) {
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
    waitForWindow(slotIndex: number): Promise<HTMLCanvasElement> {
      if (state.fatalError !== null) return Promise.reject(state.fatalError)
      const existing = state.slotsByIndex.get(slotIndex)
      if (existing && existing.xdgToplevelId !== NO_OBJECT_ID) {
        return Promise.resolve(existing.canvas)
      }
      return new Promise((resolve, reject) => {
        state.windowWaiters.set(slotIndex, { resolve, reject })
      })
    },
    getWindowTitle(slotIndex: number): string {
      return state.slotsByIndex.get(slotIndex)?.title ?? ""
    },
    getFrameCount(slotIndex: number): number {
      return state.slotsByIndex.get(slotIndex)?.frameCount ?? 0
    },
    waitForFrame(slotIndex: number, frameNumber: number): Promise<PresentedFrameInfo> {
      if (state.fatalError !== null) return Promise.reject(state.fatalError)
      const slot = state.slotsByIndex.get(slotIndex)
      if (!slot) return Promise.reject(new Error(`Unknown window slot ${slotIndex}`))
      const existing = slot.publishedFrames.get(frameNumber)
      if (existing) return Promise.resolve(existing)
      return new Promise((resolve, reject) => {
        slot.frameWaiters.set(frameNumber, { resolve, reject })
      })
    },
    sendResize(slotIndex: number, width: number, height: number): void {
      const slot = state.slotsByIndex.get(slotIndex)
      if (!slot) return
      sendConfigure(state, slot, width, height, true)
    },
    sendFractionalScale(slotIndex: number, scaleNumerator120: number): void {
      const slot = state.slotsByIndex.get(slotIndex)
      if (!slot || slot.fracScaleId === NO_OBJECT_ID) return
      sendBytes(
        state,
        encodeMessage(
          slot.fracScaleId,
          WL.FRAC_SCALE_EVENT_PREFERRED,
          u32Words([scaleNumerator120]),
        ),
      )
    },
    sendPointerDrag(slotIndex: number, x0: number, y0: number, x1: number, y1: number): void {
      const slot = state.slotsByIndex.get(slotIndex)
      if (!slot || state.pointerId === NO_OBJECT_ID) return
      ensurePointerFocus(state, slot, x0, y0)
      sendPointerStep(state, x0, y0)
      sendPointerButton(state, WL.BUTTON_PRESSED)
      sendPointerStep(state, (x0 + x1) * 0.5, (y0 + y1) * 0.5)
      sendPointerStep(state, x1, y1)
      sendPointerButton(state, WL.BUTTON_RELEASED)
    },
    sendPointerClick(slotIndex: number, x: number, y: number): void {
      const slot = state.slotsByIndex.get(slotIndex)
      if (!slot || state.pointerId === NO_OBJECT_ID) return
      ensurePointerFocus(state, slot, x, y)
      sendPointerStep(state, x, y)
      sendPointerButton(state, WL.BUTTON_PRESSED)
      sendPointerButton(state, WL.BUTTON_RELEASED)
    },
    sendKey(slotIndex: number, evdevCode: number): void {
      const slot = state.slotsByIndex.get(slotIndex)
      if (!slot || state.keyboardId === NO_OBJECT_ID) return
      ensureKeyboardFocus(state, slot)
      sendBytes(
        state,
        encodeMessage(
          state.keyboardId,
          WL.KEYBOARD_EVENT_KEY,
          u32Words([state.nextSerial++, state.nextTimestamp++, evdevCode, WL.KEY_PRESSED]),
        ),
      )
      sendBytes(
        state,
        encodeMessage(
          state.keyboardId,
          WL.KEYBOARD_EVENT_KEY,
          u32Words([state.nextSerial++, state.nextTimestamp++, evdevCode, WL.KEY_RELEASED]),
        ),
      )
    },
    sendClose(slotIndex: number): void {
      sendCloseEvent(state, slotIndex)
    },
    waitForClipboardSelection(): Promise<ClipboardSelectionInfo> {
      if (state.fatalError !== null) return Promise.reject(state.fatalError)
      if (state.selectionSourceId !== NO_OBJECT_ID) {
        return Promise.resolve({
          sourceId: state.selectionSourceId,
          mimeTypes: Array.from(state.dataSourceMimes.get(state.selectionSourceId) ?? []),
        })
      }
      return new Promise((resolve, reject) => {
        state.selectionWaiters.add({ resolve, reject })
      })
    },
    sendClipboardClosedReader(mimeType: string): Promise<void> {
      return sendClipboardClosedReader(state, mimeType)
    },
    readClipboardSelection(mimeType: string): Promise<string> {
      return readClipboardSelection(state, mimeType)
    },
    raceFatal<T>(promise: Promise<T>): Promise<T> {
      return raceCompositorFatal(state, promise)
    },
    close(): Promise<void> {
      return closeCompositor(state)
    },
  }
}
