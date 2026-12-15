import {
  createRuntime,
  type CommandResult,
  type DisplayGpuClient,
  type DisplaySurface,
} from "@waffle-os/runtime"
import {
  EVDEV_KEYS,
  startMultiWindowWaylandCompositor,
  US_XKB_KEYMAP_TEXT,
  type MultiWindowWaylandCompositor,
  type PresentedFrameInfo,
} from "./wayland-compositor.ts"

export interface Sdl3E2eOutput {
  readonly exitCode: number
  readonly stdout: string
  readonly stderr: string
  readonly win1Title: string
  readonly win2Title: string
  readonly win1InitSize: { readonly width: number; readonly height: number }
  readonly win2InitSize: { readonly width: number; readonly height: number }
  readonly win1InitLitPixels: number
  readonly win2InitLitPixels: number
  readonly win1AnimDiffPixels: number
  readonly win2AnimDiffPixels: number
  readonly pausedDiffPixels: number
  readonly dragOrbitDiffPixels: number
  readonly resetVsPreDragDiffPixels: number
  readonly pickHighlightDiffPixels: number
  readonly shrinkSize: { readonly width: number; readonly height: number }
  readonly shrinkLitPixels: number
  readonly regrowSize: { readonly width: number; readonly height: number }
  readonly regrowLitPixels: number
  readonly afterResizeAnimDiffPixels: number
  readonly hidpiSize: { readonly width: number; readonly height: number }
  readonly hidpiLitPixels: number
  readonly win2AfterWin1CloseLitPixels: number
  readonly win2AfterWin1CloseAnimDiffPixels: number
  readonly reopenedLitPixels: number
  readonly reopenedAnimDiffPixels: number
}

const LIT_PIXEL_THRESHOLD = 46
const DIFF_CHANNEL_THRESHOLD = 10
const CANVAS_WAIT_FRAMES = 45
const RESIZE_WAIT_MAX_FRAMES = 60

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

function waitAnimationFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()))
}

async function waitPresentedCanvas(
  canvas: HTMLCanvasElement,
  expectedWidth: number,
  expectedHeight: number,
): Promise<Uint8ClampedArray> {
  for (let i = 0; i < CANVAS_WAIT_FRAMES; i += 1) {
    await waitAnimationFrame()
    if (canvas.width === expectedWidth && canvas.height === expectedHeight) {
      await waitAnimationFrame()
      return readCanvasPixels(canvas)
    }
  }
  throw new Error(
    `Timed out waiting for canvas ${expectedWidth}x${expectedHeight}, got ${canvas.width}x${canvas.height}`,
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

async function guardProcessExit<T>(
  procResult: Promise<CommandResult>,
  decoder: TextDecoder,
  promise: Promise<T>,
  label: string,
): Promise<T> {
  const winner = await Promise.race([
    promise.then((value) => ({ kind: "ok" as const, value })),
    procResult.then((res) => ({ kind: "exit" as const, res })),
  ])
  if (winner.kind === "exit") {
    throw new Error(
      `sdl3-gl-studio exited prematurely while waiting for ${label}:\nstdout:\n${decoder.decode(winner.res.stdout.bytes)}\nstderr:\n${decoder.decode(winner.res.stderr.bytes)}`,
    )
  }
  return winner.value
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

  const createdCanvases: HTMLCanvasElement[] = []
  const createdSurfaces: DisplaySurface[] = []
  const decoder = new TextDecoder()

  try {
    await runtime.filesystem.mkdirp("/bin")
    await runtime.filesystem.mkdirp("/run")
    const studioBytes = await fetchWasm("/wasm/sdl3-gl-studio.wasm")
    const keymapBytes = buildKeymapBytes()
    await Promise.all([
      runtime.filesystem.writeFile("/bin/sdl3-gl-studio", studioBytes, { mode: 0o755 }),
      runtime.filesystem.writeFile("/run/xkb-keymap", keymapBytes, { mode: 0o644 }),
    ])

    const display = await runtime.display()
    const net = await runtime.network()

    let resolveClient!: (client: DisplayGpuClient) => void
    const clientPromise = new Promise<DisplayGpuClient>((resolve) => {
      resolveClient = resolve
    })
    const session = display.createGraphicsSession((client) => resolveClient(client))

    const runDir = await runtime.filesystem.directoryHandle("/run")
    let listener
    let keymapHandle: string
    try {
      listener = await net.listenLocal({
        directory: runDir.handle,
        name: "wayland-sdl3",
        credentials: { pid: 0, uid: 1000, gid: 1000 },
      })
      keymapHandle = await listener.openFile(runDir.handle, "xkb-keymap")
    } finally {
      runDir.release()
    }

    const compositor = startMultiWindowWaylandCompositor({
      listener,
      keymapHandle,
      keymapSize: keymapBytes.byteLength,
      waitGpuClient: () => clientPromise,
      createDisplaySurface: () => {
        const canvas = document.createElement("canvas")
        canvas.width = 256
        canvas.height = 256
        document.body.appendChild(canvas)
        const surface = display.createSurface(canvas)
        createdCanvases.push(canvas)
        createdSurfaces.push(surface)
        return { canvas, surface }
      },
    })

    const proc = runtime.spawn("/bin/sdl3-gl-studio", ["/bin/sdl3-gl-studio"], {
      graphics: session,
      env: { XDG_RUNTIME_DIR: "/run", WAYLAND_DISPLAY: "wayland-sdl3" },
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
      compositor.waitForFrame(1, compositor.getFrameCount(1) + 3),
      "win1 anim frame",
    )
    const w1p2 = await waitPresentedCanvas(win1Canvas, w1fNext.width, w1fNext.height)
    const w2fNext = await guardExit(
      compositor.waitForFrame(2, compositor.getFrameCount(2) + 3),
      "win2 anim frame",
    )
    const w2p2 = await waitPresentedCanvas(win2Canvas, w2fNext.width, w2fNext.height)

    const win1Title = compositor.getWindowTitle(1)
    const win2Title = compositor.getWindowTitle(2)

    /* 2. Pause spin via Space key, verify spin stops, then drag pointer to orbit 3D camera. */
    compositor.sendKey(1, EVDEV_KEYS.SPACE)
    const w1PausedA = await guardExit(
      compositor.waitForFrame(1, compositor.getFrameCount(1) + 3),
      "win1 paused A",
    )
    const pausedPixelsA = await waitPresentedCanvas(win1Canvas, w1PausedA.width, w1PausedA.height)
    const w1PausedB = await guardExit(
      compositor.waitForFrame(1, compositor.getFrameCount(1) + 2),
      "win1 paused B",
    )
    const pausedPixelsB = await waitPresentedCanvas(win1Canvas, w1PausedB.width, w1PausedB.height)
    const pausedDiffPixels = countDiffPixels(pausedPixelsA, pausedPixelsB)

    compositor.sendPointerDrag(1, 160, 120, 235, 160)
    const w1Drag = await guardExit(
      compositor.waitForFrame(1, compositor.getFrameCount(1) + 3),
      "win1 post-drag",
    )
    const dragPixels = await waitPresentedCanvas(win1Canvas, w1Drag.width, w1Drag.height)
    const dragOrbitDiffPixels = countDiffPixels(pausedPixelsB, dragPixels)

    /* Reset camera via R key and verify pixels return close to pre-drag view. */
    compositor.sendKey(1, EVDEV_KEYS.R)
    const w1Reset = await guardExit(
      compositor.waitForFrame(1, compositor.getFrameCount(1) + 3),
      "win1 post-reset",
    )
    const resetPixels = await waitPresentedCanvas(win1Canvas, w1Reset.width, w1Reset.height)
    const resetVsPreDragDiffPixels = countDiffPixels(pausedPixelsB, resetPixels)

    /* 3. Click center of Window 1 (hit cube -> obj=1 highlight), then corner (bg -> obj=0). */
    compositor.sendPointerClick(1, 160, 120)
    const w1Picked = await guardExit(
      compositor.waitForFrame(1, compositor.getFrameCount(1) + 3),
      "win1 post-pick-hit",
    )
    const pickedPixels = await waitPresentedCanvas(win1Canvas, w1Picked.width, w1Picked.height)
    const pickHighlightDiffPixels = countDiffPixels(resetPixels, pickedPixels)

    compositor.sendPointerClick(1, 12, 12)
    await guardExit(
      compositor.waitForFrame(1, compositor.getFrameCount(1) + 3),
      "win1 post-pick-bg",
    )

    /* Resume spin via Space key. */
    compositor.sendKey(1, EVDEV_KEYS.SPACE)
    await guardExit(compositor.waitForFrame(1, compositor.getFrameCount(1) + 2), "win1 resumed")

    /* 4. Live resize: shrink (200x160), regrow (280x220), then HiDPI 2.0x (560x440). */
    compositor.sendResize(1, 200, 160)
    const shrinkInfo = await waitForSizeFrame(compositor, 1, 200, 160, guardExit)
    const shrinkPixels = await waitPresentedCanvas(win1Canvas, shrinkInfo.width, shrinkInfo.height)

    compositor.sendResize(1, 280, 220)
    const regrowInfo = await waitForSizeFrame(compositor, 1, 280, 220, guardExit)
    const regrowPixelsA = await waitPresentedCanvas(win1Canvas, regrowInfo.width, regrowInfo.height)
    const regrowNext = await guardExit(
      compositor.waitForFrame(1, regrowInfo.frameNumber + 3),
      "win1 post-resize anim",
    )
    const regrowPixelsB = await waitPresentedCanvas(win1Canvas, regrowNext.width, regrowNext.height)

    compositor.sendFractionalScale(1, 240)
    const hidpiInfo = await waitForSizeFrame(compositor, 1, 560, 440, guardExit)
    const hidpiPixels = await waitPresentedCanvas(win1Canvas, hidpiInfo.width, hidpiInfo.height)

    /* 5. Close Window 1 while Window 2 keeps rendering fresh animated frames uninterrupted. */
    compositor.sendClose(1)
    const w2StartAfterClose = compositor.getFrameCount(2) + 3
    const w2AfterA = await guardExit(
      compositor.waitForFrame(2, w2StartAfterClose),
      "win2 after win1 close A",
    )
    const w2AfterPixelsA = await waitPresentedCanvas(win2Canvas, w2AfterA.width, w2AfterA.height)
    const w2AfterB = await guardExit(
      compositor.waitForFrame(2, w2AfterA.frameNumber + 3),
      "win2 after win1 close B",
    )
    const w2AfterPixelsB = await waitPresentedCanvas(win2Canvas, w2AfterB.width, w2AfterB.height)

    /* 6. Repeated open/close lifecycle: press N on Window 2 to reopen Window 1 (slot 3). */
    compositor.sendKey(2, EVDEV_KEYS.N)
    const win3Canvas = await guardExit(compositor.waitForWindow(3), "reopened window slot 3")
    const w3f1 = await guardExit(compositor.waitForFrame(3, 1), "reopened frame 1")
    const w3p1 = await waitPresentedCanvas(win3Canvas, w3f1.width, w3f1.height)
    const w3f2 = await guardExit(
      compositor.waitForFrame(3, w3f1.frameNumber + 3),
      "reopened frame 2",
    )
    const w3p2 = await waitPresentedCanvas(win3Canvas, w3f2.width, w3f2.height)

    /* Close reopened window, verify Window 2 keeps running, then close Window 2 to exit cleanly. */
    compositor.sendClose(3)
    await guardExit(
      compositor.waitForFrame(2, compositor.getFrameCount(2) + 2),
      "win2 after slot 3 close",
    )
    compositor.sendClose(2)

    const result = await proc.result
    await compositor.close()
    await listener.release(keymapHandle).catch(() => {})

    return {
      exitCode: result.exit?.kind === "exited" ? result.exit.code : -1,
      stdout: decoder.decode(result.stdout.bytes),
      stderr: decoder.decode(result.stderr.bytes),
      win1Title,
      win2Title,
      win1InitSize: { width: w1f1.width, height: w1f1.height },
      win2InitSize: { width: w2f1.width, height: w2f1.height },
      win1InitLitPixels: countLitPixels(w1p1),
      win2InitLitPixels: countLitPixels(w2p1),
      win1AnimDiffPixels: countDiffPixels(w1p1, w1p2),
      win2AnimDiffPixels: countDiffPixels(w2p1, w2p2),
      pausedDiffPixels,
      dragOrbitDiffPixels,
      resetVsPreDragDiffPixels,
      pickHighlightDiffPixels,
      shrinkSize: { width: shrinkInfo.width, height: shrinkInfo.height },
      shrinkLitPixels: countLitPixels(shrinkPixels),
      regrowSize: { width: regrowInfo.width, height: regrowInfo.height },
      regrowLitPixels: countLitPixels(regrowPixelsA),
      afterResizeAnimDiffPixels: countDiffPixels(regrowPixelsA, regrowPixelsB),
      hidpiSize: { width: hidpiInfo.width, height: hidpiInfo.height },
      hidpiLitPixels: countLitPixels(hidpiPixels),
      win2AfterWin1CloseLitPixels: countLitPixels(w2AfterPixelsA),
      win2AfterWin1CloseAnimDiffPixels: countDiffPixels(w2AfterPixelsA, w2AfterPixelsB),
      reopenedLitPixels: countLitPixels(w3p1),
      reopenedAnimDiffPixels: countDiffPixels(w3p1, w3p2),
    }
  } finally {
    for (const surface of createdSurfaces) {
      surface.dispose()
    }
    for (const canvas of createdCanvases) {
      canvas.remove()
    }
    await runtime.dispose()
  }
}

Object.assign(globalThis, { __runSdl3StudioE2e: runSdl3StudioE2e })
