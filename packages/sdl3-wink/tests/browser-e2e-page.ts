import {
  createRuntime,
  type CommandResult,
  type DisplayGpuClient,
  type DisplaySurface,
  type Runtime,
  type RuntimeDisplay,
  type RuntimeLocalListener,
  type RuntimeNetwork,
} from "@waffle-os/runtime"
import {
  EVDEV_KEYS,
  startMultiWindowWaylandCompositor,
  US_XKB_KEYMAP_TEXT,
  type MultiWindowWaylandCompositor,
  type PresentedFrameInfo,
} from "./wayland-compositor.ts"

export interface Sdl3ContractOutput {
  readonly exitCode: number
  readonly stdout: string
  readonly stderr: string
  readonly clipboardOffers: readonly string[]
  readonly clipboardText: string
  readonly postClipboardLitPixels: number
  readonly preWatchResizeGen: number
  readonly watchResizeGen: number
  readonly watchResizeSize: { readonly width: number; readonly height: number }
  readonly watchResizeCenterRgb: readonly [number, number, number]
  readonly reinitLitPixels: number
}

export interface Sdl3E2eOutput {
  readonly exitCode: number
  readonly stdout: string
  readonly stderr: string
  readonly win1Title: string
  readonly win2Title: string
  readonly win1InitSize: { readonly width: number; readonly height: number }
  readonly win2InitSize: { readonly width: number; readonly height: number }
  readonly win1InitResizeGen: number
  readonly win1InitLitPixels: number
  readonly win2InitLitPixels: number
  readonly win1AnimDiffPixels: number
  readonly win2AnimDiffPixels: number
  readonly dragOrbitDiffPixels: number
  readonly resetVsPreDragDiffPixels: number
  readonly pickHighlightDiffPixels: number
  readonly shrinkSize: { readonly width: number; readonly height: number }
  readonly shrinkResizeGen: number
  readonly shrinkLitPixels: number
  readonly regrowSize: { readonly width: number; readonly height: number }
  readonly regrowResizeGen: number
  readonly regrowLitPixels: number
  readonly afterResizeAnimDiffPixels: number
  readonly hidpiSize: { readonly width: number; readonly height: number }
  readonly hidpiResizeGen: number
  readonly hidpiLitPixels: number
  readonly win2AfterWin1CloseLitPixels: number
  readonly win2AfterWin1CloseAnimDiffPixels: number
  readonly reopenedLitPixels: number
  readonly reopenedAnimDiffPixels: number
  readonly contract: Sdl3ContractOutput
}

const INITIAL_CANVAS_DIM = 256
const LIT_PIXEL_THRESHOLD = 46
const DIFF_CHANNEL_THRESHOLD = 10
const CANVAS_WAIT_FRAMES = 60
const RESIZE_WAIT_MAX_FRAMES = 60
const STILL_WAIT_MAX_SAMPLES = 60
const WAYLAND_SOCKET_NAME = "wayland-sdl3"
const CONTRACT_SOCKET_NAME = "wayland-sdl3-contract"
const CONTRACT_SHARED_SLOT = 3
const CONTRACT_REINIT_SLOT = 4
const CONTRACT_WATCH_RESIZE_W = 224
const CONTRACT_WATCH_RESIZE_H = 168
const CLIPBOARD_TEXT_MIME = "text/plain;charset=utf-8"
const SHRINK_W = 200
const SHRINK_H = 160
const REGROW_W = 280
const REGROW_H = 220
const HIDPI_SCALE_2X = 240
const HIDPI_W = 560
const HIDPI_H = 440
const WIN1_CENTER_X = 160
const WIN1_CENTER_Y = 120
const WIN1_DRAG_END_X = 235
const WIN1_DRAG_END_Y = 160
const WIN1_BG_CLICK_COORD = 12
const ANIM_FRAME_DELTA = 3
const SETTLE_FRAME_DELTA = 2

const RACE_KIND = {
  OK: "ok",
  EXIT: "exit",
} as const

interface MultiWindowSessionContext {
  readonly session: ReturnType<RuntimeDisplay["createGraphicsSession"]>
  readonly compositor: MultiWindowWaylandCompositor
}

function readCanvasPixels(canvas: HTMLCanvasElement): Uint8ClampedArray {
  const probe = document.createElement("canvas")
  probe.width = canvas.width
  probe.height = canvas.height
  const ctx = probe.getContext("2d")
  if (!ctx) throw new Error("2D context unavailable")
  ctx.drawImage(canvas, 0, 0)
  return ctx.getImageData(0, 0, canvas.width, canvas.height).data
}

function countLitPixels(data: Uint8ClampedArray): number {
  let count = 0
  for (let i = 0; i < data.length; i += 4) {
    if (
      data[i]! > LIT_PIXEL_THRESHOLD ||
      data[i + 1]! > LIT_PIXEL_THRESHOLD ||
      data[i + 2]! > LIT_PIXEL_THRESHOLD
    ) {
      count += 1
    }
  }
  return count
}

function countDiffPixels(a: Uint8ClampedArray, b: Uint8ClampedArray): number {
  const len = Math.min(a.length, b.length)
  let diff = 0
  for (let i = 0; i < len; i += 4) {
    const dr = Math.abs(a[i]! - b[i]!)
    const dg = Math.abs(a[i + 1]! - b[i + 1]!)
    const db = Math.abs(a[i + 2]! - b[i + 2]!)
    if (dr > DIFF_CHANNEL_THRESHOLD || dg > DIFF_CHANNEL_THRESHOLD || db > DIFF_CHANNEL_THRESHOLD) {
      diff += 1
    }
  }
  return diff
}

function sampleCenterRgb(
  data: Uint8ClampedArray,
  width: number,
  height: number,
): readonly [number, number, number] {
  const cx = Math.floor(width / 2)
  const cy = Math.floor(height / 2)
  const offset = (cy * width + cx) * 4
  return [data[offset]!, data[offset + 1]!, data[offset + 2]!]
}

function waitAnimationFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()))
}

async function waitPresentedCanvas(
  canvas: HTMLCanvasElement,
  expectedWidth: number,
  expectedHeight: number,
  previousPixels?: Uint8ClampedArray,
): Promise<Uint8ClampedArray> {
  for (let i = 0; i < CANVAS_WAIT_FRAMES; i += 1) {
    await waitAnimationFrame()
    if (canvas.width !== expectedWidth || canvas.height !== expectedHeight) continue
    const pixels = readCanvasPixels(canvas)
    if (countLitPixels(pixels) === 0) continue
    if (previousPixels && countDiffPixels(pixels, previousPixels) === 0) continue
    return pixels
  }
  throw new Error(
    `Timed out waiting for lit canvas ${expectedWidth}x${expectedHeight}, got ${canvas.width}x${canvas.height}`,
  )
}

async function fetchWasm(url: string): Promise<Uint8Array> {
  const response = await fetch(url)
  if (!response.ok) throw new Error(`Failed to fetch ${url}: HTTP ${response.status}`)
  return new Uint8Array(await response.arrayBuffer())
}

function buildKeymapBytes(): Uint8Array {
  const encoded = new TextEncoder().encode(US_XKB_KEYMAP_TEXT)
  const nulTerminated = new Uint8Array(encoded.byteLength + 1)
  nulTerminated.set(encoded, 0)
  return nulTerminated
}

async function waitForSizeFrame(
  compositor: MultiWindowWaylandCompositor,
  slotIndex: number,
  expectedWidth: number,
  expectedHeight: number,
  guardExit: <T>(promise: Promise<T>, label: string) => Promise<T>,
): Promise<PresentedFrameInfo> {
  let targetFrame = compositor.getFrameCount(slotIndex) + 1
  for (let attempt = 0; attempt < RESIZE_WAIT_MAX_FRAMES; attempt += 1) {
    const info = await guardExit(
      compositor.waitForFrame(slotIndex, targetFrame),
      `slot ${slotIndex} resize ${expectedWidth}x${expectedHeight} (frame ${targetFrame})`,
    )
    if (info.width === expectedWidth && info.height === expectedHeight) {
      return info
    }
    targetFrame = info.frameNumber + 1
  }
  throw new Error(
    `Window slot ${slotIndex} never presented ${expectedWidth}x${expectedHeight} within ${RESIZE_WAIT_MAX_FRAMES} frames`,
  )
}

/**
 * While the spin is paused, waits until a window shows the same picture twice, SETTLE_FRAME_DELTA
 * frames apart. The guest reads input a varying number of frames after it was sent, so a fixed
 * frame count can still catch the picture from before it. `previousPixels` is that picture.
 */
async function waitForStillWindow(
  compositor: MultiWindowWaylandCompositor,
  slotIndex: number,
  canvas: HTMLCanvasElement,
  guardExit: <T>(promise: Promise<T>, label: string) => Promise<T>,
  label: string,
  previousPixels?: Uint8ClampedArray,
): Promise<Uint8ClampedArray> {
  let lastPixels: Uint8ClampedArray | undefined
  for (let sample = 0; sample < STILL_WAIT_MAX_SAMPLES; sample += 1) {
    const info = await guardExit(
      compositor.waitForFrame(slotIndex, compositor.getFrameCount(slotIndex) + SETTLE_FRAME_DELTA),
      label,
    )
    const pixels = await waitPresentedCanvas(canvas, info.width, info.height)
    const still = lastPixels !== undefined && countDiffPixels(lastPixels, pixels) === 0
    const reacted = previousPixels === undefined || countDiffPixels(previousPixels, pixels) > 0
    if (still && reacted) return pixels
    lastPixels = pixels
  }
  throw new Error(`${label}: no new, still picture within ${STILL_WAIT_MAX_SAMPLES} samples`)
}

async function guardProcessExit<T>(
  procResult: Promise<CommandResult>,
  decoder: TextDecoder,
  promise: Promise<T>,
  label: string,
): Promise<T> {
  const winner = await Promise.race([
    promise.then((value) => ({ kind: RACE_KIND.OK, value })),
    procResult.then((res) => ({ kind: RACE_KIND.EXIT, res })),
  ])
  if (winner.kind === RACE_KIND.EXIT) {
    throw new Error(
      `sdl3-gl-studio exited prematurely while waiting for ${label}:\nstdout:\n${decoder.decode(winner.res.stdout.bytes)}\nstderr:\n${decoder.decode(winner.res.stderr.bytes)}`,
    )
  }
  return winner.value
}

function disposeSingleSurface(surface: DisplaySurface): unknown {
  try {
    surface.dispose()
    return null
  } catch (error) {
    return error
  }
}

function disposeAllSurfacesAndCanvases(
  surfaces: readonly DisplaySurface[],
  canvases: readonly HTMLCanvasElement[],
): void {
  let firstError: unknown = null
  try {
    for (const surface of surfaces) {
      const error = disposeSingleSurface(surface)
      if (error !== null && firstError === null) firstError = error
    }
  } finally {
    for (const canvas of canvases) {
      canvas.remove()
    }
  }
  if (firstError !== null) throw firstError
}

async function closeCompositorAndKeymap(
  compositor: MultiWindowWaylandCompositor | undefined,
  listener: RuntimeLocalListener | undefined,
  keymapHandle: string | undefined,
): Promise<void> {
  try {
    if (compositor) await compositor.close()
  } finally {
    if (listener && keymapHandle !== undefined) {
      await listener.release(keymapHandle).catch(() => {})
    }
  }
}

async function listenWaylandWithKeymap(
  runtime: Runtime,
  net: RuntimeNetwork,
  socketName: string,
): Promise<{ readonly listener: RuntimeLocalListener; readonly keymapHandle: string }> {
  const runDir = await runtime.filesystem.directoryHandle("/run")
  try {
    const listener = await net.listenLocal({
      directory: runDir.handle,
      name: socketName,
      credentials: { pid: 0, uid: 1000, gid: 1000 },
    })
    const keymapHandle = await listener.openFile(runDir.handle, "xkb-keymap")
    return { listener, keymapHandle }
  } finally {
    runDir.release()
  }
}

async function withMultiWindowSession<T>(
  runtime: Runtime,
  display: RuntimeDisplay,
  net: RuntimeNetwork,
  socketName: string,
  keymapSize: number,
  run: (ctx: MultiWindowSessionContext) => Promise<T>,
): Promise<T> {
  const createdCanvases: HTMLCanvasElement[] = []
  const createdSurfaces: DisplaySurface[] = []
  let listener: RuntimeLocalListener | undefined
  let keymapHandle: string | undefined
  let compositor: MultiWindowWaylandCompositor | undefined

  try {
    let resolveClient!: (client: DisplayGpuClient) => void
    const clientPromise = new Promise<DisplayGpuClient>((resolve) => {
      resolveClient = resolve
    })
    const session = display.createGraphicsSession((client) => resolveClient(client))
    const bound = await listenWaylandWithKeymap(runtime, net, socketName)
    listener = bound.listener
    keymapHandle = bound.keymapHandle

    compositor = startMultiWindowWaylandCompositor({
      listener,
      keymapHandle,
      keymapSize,
      waitGpuClient: () => clientPromise,
      createDisplaySurface: () => {
        const canvas = document.createElement("canvas")
        canvas.width = INITIAL_CANVAS_DIM
        canvas.height = INITIAL_CANVAS_DIM
        document.body.appendChild(canvas)
        createdCanvases.push(canvas)
        const surface = display.createSurface(canvas)
        createdSurfaces.push(surface)
        return { canvas, surface }
      },
    })
    return await run({ session, compositor })
  } finally {
    try {
      await closeCompositorAndKeymap(compositor, listener, keymapHandle)
    } finally {
      disposeAllSurfacesAndCanvases(createdSurfaces, createdCanvases)
    }
  }
}

async function runStudioScenario(
  runtime: Runtime,
  decoder: TextDecoder,
  ctx: MultiWindowSessionContext,
): Promise<Omit<Sdl3E2eOutput, "contract">> {
  const { session, compositor } = ctx
  const proc = runtime.spawn("/bin/sdl3-gl-studio", ["/bin/sdl3-gl-studio"], {
    graphics: session,
    env: { XDG_RUNTIME_DIR: "/run", WAYLAND_DISPLAY: WAYLAND_SOCKET_NAME },
  })
  const guardExit = <T>(promise: Promise<T>, label: string): Promise<T> =>
    guardProcessExit(proc.result, decoder, promise, label)

  /* 1. Wait for both windows to open and render animated 3D frames independently. */
  const win1Canvas = await guardExit(compositor.waitForWindow(1), "window 1 open")
  const win2Canvas = await guardExit(compositor.waitForWindow(2), "window 2 open")

  const w1f1 = await guardExit(compositor.waitForFrame(1, 1), "win1 frame 1")
  const w1p1 = await waitPresentedCanvas(win1Canvas, w1f1.width, w1f1.height)
  const w2f1 = await guardExit(compositor.waitForFrame(2, 1), "win2 frame 1")
  const w2p1 = await waitPresentedCanvas(win2Canvas, w2f1.width, w2f1.height)

  const w1fNext = await guardExit(
    compositor.waitForFrame(1, compositor.getFrameCount(1) + ANIM_FRAME_DELTA),
    "win1 anim frame",
  )
  const w1p2 = await waitPresentedCanvas(win1Canvas, w1fNext.width, w1fNext.height, w1p1)
  const w2fNext = await guardExit(
    compositor.waitForFrame(2, compositor.getFrameCount(2) + ANIM_FRAME_DELTA),
    "win2 anim frame",
  )
  const w2p2 = await waitPresentedCanvas(win2Canvas, w2fNext.width, w2fNext.height, w2p1)

  const win1Title = compositor.getWindowTitle(1)
  const win2Title = compositor.getWindowTitle(2)

  /* 2. Pause spin via Space key, verify spin stops, then drag pointer to orbit 3D camera. */
  compositor.sendKey(1, EVDEV_KEYS.SPACE)
  const pausedPixels = await waitForStillWindow(compositor, 1, win1Canvas, guardExit, "win1 paused")

  compositor.sendPointerDrag(1, WIN1_CENTER_X, WIN1_CENTER_Y, WIN1_DRAG_END_X, WIN1_DRAG_END_Y)
  const dragPixels = await waitForStillWindow(
    compositor,
    1,
    win1Canvas,
    guardExit,
    "win1 post-drag",
    pausedPixels,
  )
  const dragOrbitDiffPixels = countDiffPixels(pausedPixels, dragPixels)

  /* Reset camera via R key and verify pixels return close to pre-drag view. */
  compositor.sendKey(1, EVDEV_KEYS.R)
  const resetPixels = await waitForStillWindow(
    compositor,
    1,
    win1Canvas,
    guardExit,
    "win1 post-reset",
    dragPixels,
  )
  const resetVsPreDragDiffPixels = countDiffPixels(pausedPixels, resetPixels)

  /* 3. Click center of Window 1 (hit cube -> obj=1 highlight), then corner (bg -> obj=0). */
  compositor.sendPointerClick(1, WIN1_CENTER_X, WIN1_CENTER_Y)
  const w1Picked = await guardExit(
    compositor.waitForFrame(1, compositor.getFrameCount(1) + ANIM_FRAME_DELTA),
    "win1 post-pick-hit",
  )
  const pickedPixels = await waitPresentedCanvas(
    win1Canvas,
    w1Picked.width,
    w1Picked.height,
    resetPixels,
  )
  const pickHighlightDiffPixels = countDiffPixels(resetPixels, pickedPixels)

  compositor.sendPointerClick(1, WIN1_BG_CLICK_COORD, WIN1_BG_CLICK_COORD)
  await guardExit(
    compositor.waitForFrame(1, compositor.getFrameCount(1) + ANIM_FRAME_DELTA),
    "win1 post-pick-bg",
  )

  /* Resume spin via Space key. */
  compositor.sendKey(1, EVDEV_KEYS.SPACE)
  await guardExit(
    compositor.waitForFrame(1, compositor.getFrameCount(1) + SETTLE_FRAME_DELTA),
    "win1 resumed",
  )

  /* 4. Live resize: shrink (200x160), regrow (280x220), then HiDPI 2.0x (560x440). */
  compositor.sendResize(1, SHRINK_W, SHRINK_H)
  const shrinkInfo = await waitForSizeFrame(compositor, 1, SHRINK_W, SHRINK_H, guardExit)
  const shrinkPixels = await waitPresentedCanvas(win1Canvas, shrinkInfo.width, shrinkInfo.height)

  compositor.sendResize(1, REGROW_W, REGROW_H)
  const regrowInfo = await waitForSizeFrame(compositor, 1, REGROW_W, REGROW_H, guardExit)
  const regrowPixelsA = await waitPresentedCanvas(win1Canvas, regrowInfo.width, regrowInfo.height)
  const regrowNext = await guardExit(
    compositor.waitForFrame(1, regrowInfo.frameNumber + ANIM_FRAME_DELTA),
    "win1 post-resize anim",
  )
  const regrowPixelsB = await waitPresentedCanvas(
    win1Canvas,
    regrowNext.width,
    regrowNext.height,
    regrowPixelsA,
  )

  compositor.sendFractionalScale(1, HIDPI_SCALE_2X)
  const hidpiInfo = await waitForSizeFrame(compositor, 1, HIDPI_W, HIDPI_H, guardExit)
  const hidpiPixels = await waitPresentedCanvas(win1Canvas, hidpiInfo.width, hidpiInfo.height)

  /* 5. Close Window 1 while Window 2 keeps rendering fresh animated frames uninterrupted. */
  compositor.sendClose(1)
  const w2AfterA = await guardExit(
    compositor.waitForFrame(2, compositor.getFrameCount(2) + ANIM_FRAME_DELTA),
    "win2 after win1 close A",
  )
  const w2AfterPixelsA = await waitPresentedCanvas(win2Canvas, w2AfterA.width, w2AfterA.height)
  const w2AfterB = await guardExit(
    compositor.waitForFrame(2, w2AfterA.frameNumber + ANIM_FRAME_DELTA),
    "win2 after win1 close B",
  )
  const w2AfterPixelsB = await waitPresentedCanvas(
    win2Canvas,
    w2AfterB.width,
    w2AfterB.height,
    w2AfterPixelsA,
  )

  /* 6. Repeated open/close lifecycle: press N on Window 2 to reopen Window 1 (slot 3). */
  compositor.sendKey(2, EVDEV_KEYS.N)
  const win3Canvas = await guardExit(compositor.waitForWindow(3), "reopened window slot 3")
  const w3f1 = await guardExit(compositor.waitForFrame(3, 1), "reopened frame 1")
  const w3p1 = await waitPresentedCanvas(win3Canvas, w3f1.width, w3f1.height)
  const w3f2 = await guardExit(
    compositor.waitForFrame(3, w3f1.frameNumber + ANIM_FRAME_DELTA),
    "reopened frame 2",
  )
  const w3p2 = await waitPresentedCanvas(win3Canvas, w3f2.width, w3f2.height, w3p1)

  /* Close reopened window, verify Window 2 keeps running, then close Window 2 to exit cleanly. */
  compositor.sendClose(3)
  await guardExit(
    compositor.waitForFrame(2, compositor.getFrameCount(2) + SETTLE_FRAME_DELTA),
    "win2 after slot 3 close",
  )
  compositor.sendClose(2)

  const result = await compositor.raceFatal(proc.result)
  return {
    exitCode: result.exit?.kind === "exited" ? result.exit.code : -1,
    stdout: decoder.decode(result.stdout.bytes),
    stderr: decoder.decode(result.stderr.bytes),
    win1Title,
    win2Title,
    win1InitSize: { width: w1f1.width, height: w1f1.height },
    win2InitSize: { width: w2f1.width, height: w2f1.height },
    win1InitResizeGen: w1f1.resizeGeneration,
    win1InitLitPixels: countLitPixels(w1p1),
    win2InitLitPixels: countLitPixels(w2p1),
    win1AnimDiffPixels: countDiffPixels(w1p1, w1p2),
    win2AnimDiffPixels: countDiffPixels(w2p1, w2p2),
    dragOrbitDiffPixels,
    resetVsPreDragDiffPixels,
    pickHighlightDiffPixels,
    shrinkSize: { width: shrinkInfo.width, height: shrinkInfo.height },
    shrinkResizeGen: shrinkInfo.resizeGeneration,
    shrinkLitPixels: countLitPixels(shrinkPixels),
    regrowSize: { width: regrowInfo.width, height: regrowInfo.height },
    regrowResizeGen: regrowInfo.resizeGeneration,
    regrowLitPixels: countLitPixels(regrowPixelsA),
    afterResizeAnimDiffPixels: countDiffPixels(regrowPixelsA, regrowPixelsB),
    hidpiSize: { width: hidpiInfo.width, height: hidpiInfo.height },
    hidpiResizeGen: hidpiInfo.resizeGeneration,
    hidpiLitPixels: countLitPixels(hidpiPixels),
    win2AfterWin1CloseLitPixels: countLitPixels(w2AfterPixelsA),
    win2AfterWin1CloseAnimDiffPixels: countDiffPixels(w2AfterPixelsA, w2AfterPixelsB),
    reopenedLitPixels: countLitPixels(w3p1),
    reopenedAnimDiffPixels: countDiffPixels(w3p1, w3p2),
  }
}

async function runContractScenario(
  runtime: Runtime,
  decoder: TextDecoder,
  ctx: MultiWindowSessionContext,
): Promise<Sdl3ContractOutput> {
  const { session, compositor } = ctx
  const proc = runtime.spawn("/bin/sdl3-gl-contract-test", ["/bin/sdl3-gl-contract-test"], {
    graphics: session,
    env: { XDG_RUNTIME_DIR: "/run", WAYLAND_DISPLAY: CONTRACT_SOCKET_NAME },
  })
  const guardExit = <T>(promise: Promise<T>, label: string): Promise<T> =>
    guardProcessExit(proc.result, decoder, promise, label)

  const sharedCanvas = await guardExit(
    compositor.waitForWindow(CONTRACT_SHARED_SLOT),
    "contract shared window open",
  )
  const sharedFrame = await guardExit(
    compositor.waitForFrame(CONTRACT_SHARED_SLOT, 1),
    "contract shared frame 1",
  )
  const sharedPixels1 = await waitPresentedCanvas(
    sharedCanvas,
    sharedFrame.width,
    sharedFrame.height,
  )

  const selection = await guardExit(
    compositor.waitForClipboardSelection(),
    "contract clipboard selection",
  )
  await guardExit(
    compositor.sendClipboardClosedReader(CLIPBOARD_TEXT_MIME),
    "contract closed clipboard reader send",
  )
  compositor.sendKey(CONTRACT_SHARED_SLOT, EVDEV_KEYS.SPACE)

  const postClipboardFrame = await guardExit(
    compositor.waitForFrame(CONTRACT_SHARED_SLOT, 2),
    "contract post-clipboard frame 2",
  )
  const postClipboardPixels = await waitPresentedCanvas(
    sharedCanvas,
    postClipboardFrame.width,
    postClipboardFrame.height,
    sharedPixels1,
  )
  const clipboardText = await guardExit(
    compositor.readClipboardSelection(CLIPBOARD_TEXT_MIME),
    "contract live clipboard read",
  )
  compositor.sendKey(CONTRACT_SHARED_SLOT, EVDEV_KEYS.R)

  /* Wait for the watch-installed barrier frame (frame 3), then trigger resize while main-loop rendering is paused. */
  const preWatchFrame = await guardExit(
    compositor.waitForFrame(CONTRACT_SHARED_SLOT, 3),
    "contract watch barrier frame 3",
  )
  compositor.sendResize(CONTRACT_SHARED_SLOT, CONTRACT_WATCH_RESIZE_W, CONTRACT_WATCH_RESIZE_H)
  const watchFrame = await guardExit(
    compositor.waitForFrame(CONTRACT_SHARED_SLOT, 4),
    "contract watch-only resize frame 4",
  )
  const watchPixels = await waitPresentedCanvas(sharedCanvas, watchFrame.width, watchFrame.height)
  const watchResizeCenterRgb = sampleCenterRgb(watchPixels, watchFrame.width, watchFrame.height)
  compositor.sendKey(CONTRACT_SHARED_SLOT, EVDEV_KEYS.N)

  const reinitCanvas = await guardExit(
    compositor.waitForWindow(CONTRACT_REINIT_SLOT),
    "contract reinit window open",
  )
  const reinitFrame = await guardExit(
    compositor.waitForFrame(CONTRACT_REINIT_SLOT, 1),
    "contract reinit frame 1",
  )
  const reinitPixels = await waitPresentedCanvas(
    reinitCanvas,
    reinitFrame.width,
    reinitFrame.height,
  )

  compositor.sendClose(CONTRACT_REINIT_SLOT)
  const result = await compositor.raceFatal(proc.result)
  return {
    exitCode: result.exit?.kind === "exited" ? result.exit.code : -1,
    stdout: decoder.decode(result.stdout.bytes),
    stderr: decoder.decode(result.stderr.bytes),
    clipboardOffers: selection.mimeTypes,
    clipboardText,
    postClipboardLitPixels: countLitPixels(postClipboardPixels),
    preWatchResizeGen: preWatchFrame.resizeGeneration,
    watchResizeGen: watchFrame.resizeGeneration,
    watchResizeSize: { width: watchFrame.width, height: watchFrame.height },
    watchResizeCenterRgb,
    reinitLitPixels: countLitPixels(reinitPixels),
  }
}

async function runSdl3StudioE2e(): Promise<Sdl3E2eOutput> {
  const runtime = createRuntime({
    workers: {
      fs: new URL("/workers/fs.js", location.origin),
      processOwner: new URL("/workers/process-owner.js", location.origin),
      preview1: new URL("/workers/preview1.js", location.origin),
      notification: new URL("/workers/notification.js", location.origin),
      display: new URL("/workers/display.js", location.origin),
    },
    filesystem: { storage: "memory" },
  })
  const decoder = new TextDecoder()

  try {
    await runtime.filesystem.mkdirp("/bin")
    await runtime.filesystem.mkdirp("/run")
    const [studioBytes, contractBytes] = await Promise.all([
      fetchWasm("/wasm/sdl3-gl-studio.wasm"),
      fetchWasm("/wasm/sdl3-gl-contract-test.wasm"),
    ])
    const keymapBytes = buildKeymapBytes()
    await Promise.all([
      runtime.filesystem.writeFile("/bin/sdl3-gl-studio", studioBytes, { mode: 0o755 }),
      runtime.filesystem.writeFile("/bin/sdl3-gl-contract-test", contractBytes, { mode: 0o755 }),
      runtime.filesystem.writeFile("/run/xkb-keymap", keymapBytes, { mode: 0o644 }),
    ])

    const display = await runtime.display()
    const net = await runtime.network()
    const studioOut = await withMultiWindowSession(
      runtime,
      display,
      net,
      WAYLAND_SOCKET_NAME,
      keymapBytes.byteLength,
      (ctx) => runStudioScenario(runtime, decoder, ctx),
    )
    const contract = await withMultiWindowSession(
      runtime,
      display,
      net,
      CONTRACT_SOCKET_NAME,
      keymapBytes.byteLength,
      (ctx) => runContractScenario(runtime, decoder, ctx),
    )
    return { ...studioOut, contract }
  } finally {
    await runtime.dispose()
  }
}

Object.assign(globalThis, { __runSdl3StudioE2e: runSdl3StudioE2e })
