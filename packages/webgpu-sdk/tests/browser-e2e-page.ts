import {
  createRuntime,
  type DisplayGpuClient,
  type PreparedReceipt,
  type Runtime,
  type RuntimeDisplay,
  type RuntimeNetwork,
} from "@waffle-os/runtime"
import { startMiniWaylandCompositor, type FrameSize } from "./browser-e2e-wayland.ts"

const CANVAS_INIT_DIM = 128
const RESIZE_W = 192
const RESIZE_H = 160
const WIN_A = 0
const WIN_B = 1
const BLANK_PIXEL: readonly number[] = [0, 0, 0, 0]
const MAX_COMMIT_SAMPLE_FRAMES = 60
const RACE_KIND = {
  EVENT: "event",
  EXIT: "exit",
} as const

interface ProcessTextOutput {
  readonly exitCode: number
  readonly stdout: string
  readonly stderr: string
}

interface BrowserE2eResult {
  readonly headless: ProcessTextOutput
  readonly threadedMain: ProcessTextOutput
  readonly threadedTeardown: ProcessTextOutput
  readonly threadedPostTeardown: ProcessTextOutput
  readonly wayland: {
    readonly exitCode: number
    readonly stdout: string
    readonly stderr: string
    readonly frame1Size: FrameSize
    readonly frame1CenterPixel: readonly number[]
    readonly frame1CornerPixel: readonly number[]
    readonly frame2Size: FrameSize
    readonly frame2CenterPixel: readonly number[]
  }
  readonly twoWindow: {
    readonly exitCode: number
    readonly stdout: string
    readonly stderr: string
    readonly aPublishedBeforeRelease: number
    readonly aHeld1Size: FrameSize
    readonly aHeld2Size: FrameSize
    readonly aReleasedSize: FrameSize
    readonly aCenterPixelAfterRelease: readonly number[]
    readonly bFrame2CenterPixel: readonly number[]
    readonly bFrame3CenterPixel: readonly number[]
  }
}

function sampleCanvas(canvas: HTMLCanvasElement, x: number, y: number): number[] {
  const probe = document.createElement("canvas")
  probe.width = canvas.width
  probe.height = canvas.height
  const ctx = probe.getContext("2d")
  if (!ctx) throw new Error("2D context unavailable")
  ctx.drawImage(canvas, 0, 0)
  return Array.from(ctx.getImageData(x, y, 1, 1).data)
}

function pixelsEqual(a: readonly number[], b: readonly number[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false
  }
  return true
}

async function sampleAfterCommit(
  canvas: HTMLCanvasElement,
  x: number,
  y: number,
  previousPixel: readonly number[] = BLANK_PIXEL,
): Promise<number[]> {
  let sampled: number[] = []
  for (let i = 0; i < MAX_COMMIT_SAMPLE_FRAMES; i += 1) {
    await waitAnimationFrame()
    sampled = sampleCanvas(canvas, x, y)
    if (!pixelsEqual(sampled, BLANK_PIXEL) && !pixelsEqual(sampled, previousPixel)) return sampled
  }
  return sampled
}

function waitAnimationFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()))
}

async function fetchWasm(url: string): Promise<Uint8Array> {
  const response = await fetch(url)
  if (!response.ok) throw new Error(`Failed to fetch ${url}: HTTP ${response.status}`)
  return new Uint8Array(await response.arrayBuffer())
}

async function fetchReceipt(url: string): Promise<PreparedReceipt> {
  const response = await fetch(url)
  if (!response.ok) throw new Error(`Failed to fetch ${url}: HTTP ${response.status}`)
  return (await response.json()) as PreparedReceipt
}

async function runHeadlessGpuProgram(
  runtime: Runtime,
  display: RuntimeDisplay,
  decoder: TextDecoder,
  path: string,
  argv: readonly string[],
): Promise<ProcessTextOutput> {
  const session = display.createGraphicsSession(() => {})
  const run = await runtime.run(path, Array.from(argv), { graphics: session })
  return {
    exitCode: run.exit?.kind === "exited" ? run.exit.code : -1,
    stdout: decoder.decode(run.stdout.bytes),
    stderr: decoder.decode(run.stderr.bytes),
  }
}

function createTestCanvas(): HTMLCanvasElement {
  const canvas = document.createElement("canvas")
  canvas.width = CANVAS_INIT_DIM
  canvas.height = CANVAS_INIT_DIM
  document.body.appendChild(canvas)
  return canvas
}

async function listenWaylandSocket(runtime: Runtime, net: RuntimeNetwork, name: string) {
  const runDir = await runtime.filesystem.directoryHandle("/run")
  try {
    return await net.listenLocal({
      directory: runDir.handle,
      name,
      credentials: { pid: 0, uid: 1000, gid: 1000 },
    })
  } finally {
    runDir.release()
  }
}

async function raceWithExit<T>(
  label: string,
  eventPromise: Promise<T>,
  exitPromise: Promise<{ readonly stderr: { readonly bytes: Uint8Array } }>,
  decoder: TextDecoder,
): Promise<T> {
  const winner = await Promise.race([
    eventPromise.then((value) => ({ kind: RACE_KIND.EVENT, value })),
    exitPromise.then((res) => ({ kind: RACE_KIND.EXIT, res })),
  ])
  if (winner.kind === RACE_KIND.EXIT) {
    throw new Error(`${label} exited early: ${decoder.decode(winner.res.stderr.bytes)}`)
  }
  return winner.value
}

async function runSingleWindowWayland(
  runtime: Runtime,
  display: RuntimeDisplay,
  net: RuntimeNetwork,
  decoder: TextDecoder,
): Promise<BrowserE2eResult["wayland"]> {
  const canvas = createTestCanvas()
  const displaySurface = display.createSurface(canvas)
  let resolveClient!: (client: DisplayGpuClient) => void
  const clientPromise = new Promise<DisplayGpuClient>((resolve) => {
    resolveClient = resolve
  })
  const session = display.createGraphicsSession((client) => {
    resolveClient(client)
  })
  const listener = await listenWaylandSocket(runtime, net, "wayland-0")
  const compositor = startMiniWaylandCompositor(listener, displaySurface, () => clientPromise)
  const proc = runtime.spawn("/bin/wgpu-wayland", ["/bin/wgpu-wayland"], {
    graphics: session,
    env: { XDG_RUNTIME_DIR: "/run", WAYLAND_DISPLAY: "wayland-0" },
  })

  try {
    const frame1Size = await raceWithExit(
      "wgpu-wayland frame 1",
      compositor.waitForFrame(1),
      proc.result,
      decoder,
    )
    const frame1CenterPixel = await sampleAfterCommit(canvas, 64, 64, BLANK_PIXEL)
    const frame1CornerPixel = sampleCanvas(canvas, 4, 4)
    const preResizePixel = sampleCanvas(canvas, 96, 80)

    compositor.sendResize(RESIZE_W, RESIZE_H)
    const frame2Size = await raceWithExit(
      "wgpu-wayland frame 2",
      compositor.waitForFrame(2),
      proc.result,
      decoder,
    )
    const frame2CenterPixel = await sampleAfterCommit(canvas, 96, 80, preResizePixel)

    compositor.sendClose()
    const waylandRun = await proc.result
    return {
      exitCode: waylandRun.exit?.kind === "exited" ? waylandRun.exit.code : -1,
      stdout: decoder.decode(waylandRun.stdout.bytes),
      stderr: decoder.decode(waylandRun.stderr.bytes),
      frame1Size,
      frame1CenterPixel,
      frame1CornerPixel,
      frame2Size,
      frame2CenterPixel,
    }
  } finally {
    await compositor.close()
    displaySurface.dispose()
  }
}

async function runTwoWindowWayland(
  runtime: Runtime,
  display: RuntimeDisplay,
  net: RuntimeNetwork,
  decoder: TextDecoder,
): Promise<BrowserE2eResult["twoWindow"]> {
  const canvasA = createTestCanvas()
  const canvasB = createTestCanvas()
  const surfaceA = display.createSurface(canvasA)
  const surfaceB = display.createSurface(canvasB)

  let resolveClient!: (client: DisplayGpuClient) => void
  const clientPromise = new Promise<DisplayGpuClient>((resolve) => {
    resolveClient = resolve
  })
  const session = display.createGraphicsSession((client) => {
    resolveClient(client)
  })
  const listener = await listenWaylandSocket(runtime, net, "wayland-1")
  const compositor = startMiniWaylandCompositor(listener, [surfaceA, surfaceB], () => clientPromise)
  compositor.setHold(WIN_A, true)

  const proc = runtime.spawn("/bin/wgpu-wayland-two", ["/bin/wgpu-wayland-two"], {
    graphics: session,
    env: { XDG_RUNTIME_DIR: "/run", WAYLAND_DISPLAY: "wayland-1" },
  })

  try {
    const aHeld1Size = await raceWithExit(
      "two-window A held 1",
      compositor.waitForHeld(1, WIN_A),
      proc.result,
      decoder,
    )
    await raceWithExit(
      "two-window B frame 1",
      compositor.waitForFrame(1, WIN_B),
      proc.result,
      decoder,
    )
    const bFrame1CenterPixel = await sampleAfterCommit(canvasB, 64, 64, BLANK_PIXEL)
    await raceWithExit(
      "two-window B frame 2",
      compositor.waitForFrame(2, WIN_B),
      proc.result,
      decoder,
    )
    const bFrame2CenterPixel = await sampleAfterCommit(canvasB, 64, 64, bFrame1CenterPixel)
    const aPublishedBeforeRelease = compositor.getPublishedFrameCount(WIN_A)

    /* Resize Window A while its frame tick is still held */
    compositor.sendResize(RESIZE_W, RESIZE_H, WIN_A)
    const aHeld2Size = await raceWithExit(
      "two-window A held 2",
      compositor.waitForHeld(2, WIN_A),
      proc.result,
      decoder,
    )
    await raceWithExit(
      "two-window B frame 3",
      compositor.waitForFrame(3, WIN_B),
      proc.result,
      decoder,
    )
    const bFrame3CenterPixel = await sampleAfterCommit(canvasB, 64, 64, bFrame2CenterPixel)

    /* Release Window A's held tick so Window A recovers frame-credit cleanly */
    const aReleasedSize = await compositor.releaseHeld(WIN_A)
    const aCenterPixelAfterRelease = await sampleAfterCommit(canvasA, 96, 80, BLANK_PIXEL)

    /* Window A submits Frame 3 (held again); close Window A BEFORE its tick */
    await raceWithExit(
      "two-window A held 3",
      compositor.waitForHeld(3, WIN_A),
      proc.result,
      decoder,
    )
    compositor.sendClose(WIN_A)

    const run = await proc.result
    return {
      exitCode: run.exit?.kind === "exited" ? run.exit.code : -1,
      stdout: decoder.decode(run.stdout.bytes),
      stderr: decoder.decode(run.stderr.bytes),
      aPublishedBeforeRelease,
      aHeld1Size,
      aHeld2Size,
      aReleasedSize,
      aCenterPixelAfterRelease,
      bFrame2CenterPixel,
      bFrame3CenterPixel,
    }
  } finally {
    await compositor.close()
    surfaceA.dispose()
    surfaceB.dispose()
  }
}

async function runE2e(): Promise<BrowserE2eResult> {
  const threadedReceipt = await fetchReceipt("/wasm/wgpu_threaded_e2e.receipt.json")
  const runtime = createRuntime({
    workers: {
      fs: new URL("/workers/fs.js", location.origin),
      processOwner: new URL("/workers/process-owner.js", location.origin),
      preview1: new URL("/workers/preview1.js", location.origin),
      notification: new URL("/workers/notification.js", location.origin),
      display: new URL("/workers/display.js", location.origin),
    },
    filesystem: { storage: "memory" },
    preparedReceipts: [threadedReceipt],
  })

  try {
    await runtime.filesystem.mkdirp("/bin")
    await runtime.filesystem.mkdirp("/run")
    const [demoBytes, threadedBytes, waylandBytes, twoWinBytes] = await Promise.all([
      fetchWasm("/wasm/wgpu_demo.wasm"),
      fetchWasm("/wasm/wgpu_threaded_e2e.wasm"),
      fetchWasm("/wasm/wgpu_wayland_triangle.wasm"),
      fetchWasm("/wasm/wgpu_wayland_two_window.wasm"),
    ])
    await Promise.all([
      runtime.filesystem.writeFile("/bin/wgpu-demo", demoBytes, { mode: 0o755 }),
      runtime.filesystem.writeFile("/bin/wgpu-threaded", threadedBytes, { mode: 0o755 }),
      runtime.filesystem.writeFile("/bin/wgpu-wayland", waylandBytes, { mode: 0o755 }),
      runtime.filesystem.writeFile("/bin/wgpu-wayland-two", twoWinBytes, { mode: 0o755 }),
    ])

    const display = await runtime.display()
    const net = await runtime.network()
    const decoder = new TextDecoder()

    const headless = await runHeadlessGpuProgram(runtime, display, decoder, "/bin/wgpu-demo", [
      "/bin/wgpu-demo",
    ])
    const threadedMain = await runHeadlessGpuProgram(
      runtime,
      display,
      decoder,
      "/bin/wgpu-threaded",
      ["main"],
    )
    const threadedTeardown = await runHeadlessGpuProgram(
      runtime,
      display,
      decoder,
      "/bin/wgpu-threaded",
      ["teardown"],
    )
    const threadedPostTeardown = await runHeadlessGpuProgram(
      runtime,
      display,
      decoder,
      "/bin/wgpu-threaded",
      ["main"],
    )

    const wayland = await runSingleWindowWayland(runtime, display, net, decoder)
    const twoWindow = await runTwoWindowWayland(runtime, display, net, decoder)

    return {
      headless,
      threadedMain,
      threadedTeardown,
      threadedPostTeardown,
      wayland,
      twoWindow,
    }
  } finally {
    await runtime.dispose()
  }
}

Object.assign(globalThis, { __runWebGpuSdkE2e: runE2e })
