import {
  createRuntime,
  type DisplayGpuClient,
  type DisplaySurface,
  type PreparedReceipt,
  type Runtime,
  type RuntimeDisplay,
  type RuntimeNetwork,
} from "@waffle-os/runtime"
import { runLastFrameCases, type LastFrameOutputs } from "./last-frame-page.ts"
import {
  startWinkWaylandCompositor,
  WAYLAND_REVOKE_REASON,
  type FrameSize,
  type WaylandRevokeReason,
  type WinkWaylandCompositor,
  type WinkWaylandCompositorOptions,
} from "./wayland-compositor.ts"

export interface FatalRevokeCaseOutput {
  readonly exitCode: number
  readonly stdout: string
  readonly stderr: string
  readonly frame1Size: FrameSize
  readonly frame1LitPixels: number
  readonly bindAttemptsBeforeRevoke: number
  readonly bindAttemptsAfterRevoke: number
}

export interface GuestOutput {
  readonly exitCode: number
  readonly stdout: string
  readonly stderr: string
}

export interface WinkE2eOutput {
  readonly lifecycleExt: {
    readonly exitCode: number
    readonly stdout: string
    readonly stderr: string
  }
  readonly lifecycle: {
    readonly exitCode: number
    readonly stdout: string
    readonly stderr: string
    readonly frame1Size: FrameSize
    readonly frame2Size: FrameSize
    readonly frame3Size: FrameSize
    readonly frame4Size: FrameSize
    readonly frame1LitPixels: number
    readonly frame2LitPixels: number
    readonly frame3LitPixels: number
    readonly frame4LitPixels: number
    readonly frame3CenterPixel: readonly number[]
    readonly frame4CenterPixel: readonly number[]
    readonly bindAttemptsAfterFrame3: number
    readonly bindAttemptsAfterFrame4: number
  }
  readonly fatalGrantRevoked: FatalRevokeCaseOutput
  readonly fatalSurfaceLost: FatalRevokeCaseOutput
  readonly smoke: GuestOutput
  readonly blenderCaps: GuestOutput
  readonly wgslCacheTest: GuestOutput
  readonly mipCentreTest: GuestOutput
  readonly mipCentreThreadedTest: GuestOutput
  readonly wgslNamesTest: GuestOutput
  readonly gears: {
    readonly exitCode: number
    readonly stdout: string
    readonly stderr: string
    readonly frame1Size: FrameSize
    readonly frame2Size: FrameSize
    readonly frame3Size: FrameSize
    readonly frame4Size: FrameSize
    readonly frame5Size: FrameSize
    readonly frame1LitPixels: number
    readonly frame2LitPixels: number
    readonly frame1To2DiffPixels: number
    readonly frame3LitPixels: number
    readonly frame4LitPixels: number
    readonly frame4To5DiffPixels: number
  }
  readonly gearsContinuous: {
    readonly exitCode: number
    readonly stdout: string
    readonly stderr: string
    readonly frame1Size: FrameSize
    readonly frameMidSize: FrameSize
    readonly frameLateSize: FrameSize
    readonly frame1LitPixels: number
    readonly frameMidLitPixels: number
    readonly frameLateLitPixels: number
    readonly frame1ToMidDiffPixels: number
    readonly frameMidToLateDiffPixels: number
  }
  readonly gearsResizeBurst: {
    readonly exitCode: number
    readonly stdout: string
    readonly stderr: string
    readonly frame1Size: FrameSize
    readonly frame2Size: FrameSize
    readonly frame3Size: FrameSize
    readonly frame4Size: FrameSize
    readonly frame1LitPixels: number
    readonly frame2LitPixels: number
    readonly frame3LitPixels: number
    readonly frame4LitPixels: number
    readonly frame2To4DiffPixels: number
    readonly bindAttemptsBeforeBurst: number
    readonly bindAttemptsAfterBurst: number
  }
  readonly scene: {
    readonly exitCode: number
    readonly stdout: string
    readonly stderr: string
    readonly frame1Size: FrameSize
    readonly leftPixel: readonly number[]
    readonly rightPixel: readonly number[]
    readonly cornerPixel: readonly number[]
    readonly litPixels: number
  }
  readonly threaded: {
    readonly exitCode: number
    readonly stdout: string
    readonly stderr: string
    readonly frame1Size: FrameSize
    readonly frame2Size: FrameSize
    readonly frame3Size: FrameSize
    readonly frame1CenterPixel: readonly number[]
    readonly frame2CenterPixel: readonly number[]
    readonly frame3CenterPixel: readonly number[]
  }
  readonly lastFrame: LastFrameOutputs
}

/** One wink-gears launch against a persistent workspace's WGSL cache. */
export interface WgslCacheRunOutput extends GuestOutput {
  readonly firstFrameMs: number
  readonly firstFrameLitPixels: number
  readonly cacheFiles: readonly WgslCacheFileState[]
}

export interface WgslCacheFileState {
  readonly name: string
  readonly size: number
  readonly ino: number
  readonly mtime: number
  readonly sha256: string
}

const WGSL_CACHE_HOME = "/home/wink"
const WGSL_CACHE_DIR = `${WGSL_CACHE_HOME}/.cache/wink`
const WGSL_CACHE_SOCKET = "wayland-wgsl-cache"
const INITIAL_CANVAS_DIM = 256
const GEARS_SHRINK_W = 192
const GEARS_SHRINK_H = 160
const GEARS_REGROW_W = 320
const GEARS_REGROW_H = 240
const GEARS_BURST_STEP1_W = 240
const GEARS_BURST_STEP1_H = 200
const GEARS_BURST_STEP2_W = 208
const GEARS_BURST_STEP2_H = 176
const GEARS_BURST_FINAL_W = 176
const GEARS_BURST_FINAL_H = 144
const GEARS_CONTINUOUS_MID_FRAME = 10
const GEARS_CONTINUOUS_LATE_FRAME = 20
const GEARS_CONTINUOUS_SAMPLE_FRAMES = 6
const GEARS_PING_STEP_DELAY_MS = 110
const SCENE_CORNER_COORD = 4
const GEAR_BG_THRESHOLD = 48
const DIFF_CHANNEL_THRESHOLD = 12
const MAX_PRESENT_WAIT_FRAMES = 30
const RACE_KIND = {
  FRAME: "frame",
  EXIT: "exit",
} as const

interface WindowContext {
  readonly canvas: HTMLCanvasElement
  readonly session: ReturnType<RuntimeDisplay["createGraphicsSession"]>
  readonly compositor: WinkWaylandCompositor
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

function samplePixel(data: Uint8ClampedArray, width: number, x: number, y: number): number[] {
  const offset = (y * width + x) * 4
  return [data[offset]!, data[offset + 1]!, data[offset + 2]!, data[offset + 3]!]
}

function countLitPixels(data: Uint8ClampedArray): number {
  let count = 0
  for (let i = 0; i < data.length; i += 4) {
    const r = data[i]!
    const g = data[i + 1]!
    const b = data[i + 2]!
    if (r > GEAR_BG_THRESHOLD || g > GEAR_BG_THRESHOLD || b > GEAR_BG_THRESHOLD) {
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

function waitMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function waitPresentedCanvas(
  canvas: HTMLCanvasElement,
  expectedWidth: number,
  expectedHeight: number,
  previousPixels?: Uint8ClampedArray,
): Promise<Uint8ClampedArray> {
  for (let i = 0; i < MAX_PRESENT_WAIT_FRAMES; i += 1) {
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

async function sampleBestRotatedFrame(
  canvas: HTMLCanvasElement,
  expectedWidth: number,
  expectedHeight: number,
  baselinePixels: Uint8ClampedArray,
): Promise<Uint8ClampedArray> {
  let best = await waitPresentedCanvas(canvas, expectedWidth, expectedHeight, baselinePixels)
  let bestDiff = countDiffPixels(baselinePixels, best)
  for (let i = 1; i < GEARS_CONTINUOUS_SAMPLE_FRAMES; i += 1) {
    await waitAnimationFrame()
    if (canvas.width !== expectedWidth || canvas.height !== expectedHeight) continue
    const candidate = readCanvasPixels(canvas)
    if (countLitPixels(candidate) === 0) continue
    const diff = countDiffPixels(baselinePixels, candidate)
    if (diff > bestDiff) {
      best = candidate
      bestDiff = diff
    }
  }
  return best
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

function createWindowCanvas(): HTMLCanvasElement {
  const canvas = document.createElement("canvas")
  canvas.width = INITIAL_CANVAS_DIM
  canvas.height = INITIAL_CANVAS_DIM
  document.body.appendChild(canvas)
  return canvas
}

async function listenWaylandSocket(runtime: Runtime, net: RuntimeNetwork, socketName: string) {
  const runDir = await runtime.filesystem.directoryHandle("/run")
  try {
    return await net.listenLocal({
      directory: runDir.handle,
      name: socketName,
      credentials: { pid: 0, uid: 1000, gid: 1000 },
    })
  } finally {
    runDir.release()
  }
}

function disposeSurfaceAndCanvas(
  displaySurface: DisplaySurface | undefined,
  canvas: HTMLCanvasElement,
): void {
  try {
    if (displaySurface) displaySurface.dispose()
  } finally {
    canvas.remove()
  }
}

async function withWaylandWindow<T>(
  runtime: Runtime,
  display: RuntimeDisplay,
  net: RuntimeNetwork,
  socketName: string,
  run: (ctx: WindowContext) => Promise<T>,
  compositorOptions?: WinkWaylandCompositorOptions,
): Promise<T> {
  const canvas = createWindowCanvas()
  let displaySurface: DisplaySurface | undefined
  let compositor: WinkWaylandCompositor | undefined
  try {
    displaySurface = display.createSurface(canvas)
    let resolveClient!: (client: DisplayGpuClient) => void
    const clientPromise = new Promise<DisplayGpuClient>((resolve) => {
      resolveClient = resolve
    })
    const session = display.createGraphicsSession((client) => resolveClient(client))
    const listener = await listenWaylandSocket(runtime, net, socketName)
    compositor = startWinkWaylandCompositor(
      listener,
      displaySurface,
      () => clientPromise,
      compositorOptions,
    )
    return await run({ canvas, session, compositor })
  } finally {
    try {
      if (compositor) await compositor.close()
    } finally {
      disposeSurfaceAndCanvas(displaySurface, canvas)
    }
  }
}

async function waitFrameOrExit(
  label: string,
  framePromise: Promise<FrameSize>,
  exitPromise: Promise<{
    readonly stdout: { readonly bytes: Uint8Array }
    readonly stderr: { readonly bytes: Uint8Array }
  }>,
  decoder: TextDecoder,
): Promise<FrameSize> {
  const winner = await Promise.race([
    framePromise.then((info) => ({ kind: RACE_KIND.FRAME, info })),
    exitPromise.then((res) => ({ kind: RACE_KIND.EXIT, res })),
  ])
  if (winner.kind === RACE_KIND.EXIT) {
    throw new Error(
      `${label} exited early:\nstdout: ${decoder.decode(winner.res.stdout.bytes)}\nstderr: ${decoder.decode(winner.res.stderr.bytes)}`,
    )
  }
  return winner.info
}

function runGearsWindow(
  runtime: Runtime,
  display: RuntimeDisplay,
  net: RuntimeNetwork,
  decoder: TextDecoder,
): Promise<WinkE2eOutput["gears"]> {
  return withWaylandWindow(
    runtime,
    display,
    net,
    "wayland-gears",
    async ({ canvas, session, compositor }) => {
      const proc = runtime.spawn("/bin/wink-gears", ["/bin/wink-gears"], {
        graphics: session,
        env: { XDG_RUNTIME_DIR: "/run", WAYLAND_DISPLAY: "wayland-gears" },
      })

      const frame1Size = await waitFrameOrExit(
        "wink-gears frame 1",
        compositor.waitForFrame(1),
        proc.result,
        decoder,
      )
      const frame1Pixels = await waitPresentedCanvas(canvas, frame1Size.width, frame1Size.height)

      await waitMs(GEARS_PING_STEP_DELAY_MS)
      compositor.sendPing()
      const frame2Size = await waitFrameOrExit(
        "wink-gears frame 2",
        compositor.waitForFrame(2),
        proc.result,
        decoder,
      )
      const frame2Pixels = await waitPresentedCanvas(
        canvas,
        frame2Size.width,
        frame2Size.height,
        frame1Pixels,
      )

      compositor.sendResize(GEARS_SHRINK_W, GEARS_SHRINK_H)
      const frame3Size = await waitFrameOrExit(
        "wink-gears frame 3",
        compositor.waitForFrame(3),
        proc.result,
        decoder,
      )
      const frame3Pixels = await waitPresentedCanvas(canvas, frame3Size.width, frame3Size.height)

      compositor.sendResize(GEARS_REGROW_W, GEARS_REGROW_H)
      const frame4Size = await waitFrameOrExit(
        "wink-gears frame 4",
        compositor.waitForFrame(4),
        proc.result,
        decoder,
      )
      const frame4Pixels = await waitPresentedCanvas(canvas, frame4Size.width, frame4Size.height)

      await waitMs(GEARS_PING_STEP_DELAY_MS)
      compositor.sendPing()
      const frame5Size = await waitFrameOrExit(
        "wink-gears frame 5",
        compositor.waitForFrame(5),
        proc.result,
        decoder,
      )
      const frame5Pixels = await waitPresentedCanvas(
        canvas,
        frame5Size.width,
        frame5Size.height,
        frame4Pixels,
      )

      compositor.sendClose()
      const result = await proc.result

      return {
        exitCode: result.exit?.kind === "exited" ? result.exit.code : -1,
        stdout: decoder.decode(result.stdout.bytes),
        stderr: decoder.decode(result.stderr.bytes),
        frame1Size,
        frame2Size,
        frame3Size,
        frame4Size,
        frame5Size,
        frame1LitPixels: countLitPixels(frame1Pixels),
        frame2LitPixels: countLitPixels(frame2Pixels),
        frame1To2DiffPixels: countDiffPixels(frame1Pixels, frame2Pixels),
        frame3LitPixels: countLitPixels(frame3Pixels),
        frame4LitPixels: countLitPixels(frame4Pixels),
        frame4To5DiffPixels: countDiffPixels(frame4Pixels, frame5Pixels),
      }
    },
  )
}

function runGearsContinuousWindow(
  runtime: Runtime,
  display: RuntimeDisplay,
  net: RuntimeNetwork,
  decoder: TextDecoder,
): Promise<WinkE2eOutput["gearsContinuous"]> {
  return withWaylandWindow(
    runtime,
    display,
    net,
    "wayland-gears-continuous",
    async ({ canvas, session, compositor }) => {
      const proc = runtime.spawn("/bin/wink-gears", ["/bin/wink-gears"], {
        graphics: session,
        env: { XDG_RUNTIME_DIR: "/run", WAYLAND_DISPLAY: "wayland-gears-continuous" },
      })

      const frame1Size = await waitFrameOrExit(
        "wink-gears continuous frame 1",
        compositor.waitForFrame(1),
        proc.result,
        decoder,
      )
      const frame1Pixels = await waitPresentedCanvas(canvas, frame1Size.width, frame1Size.height)

      /* Wait for continuous frame-callback progression and sample across a short window so
       * periodic 18-degree gear-tooth symmetry cannot alias a single snapshot. */
      const frameMidSize = await waitFrameOrExit(
        "wink-gears continuous mid frame",
        compositor.waitForFrame(GEARS_CONTINUOUS_MID_FRAME),
        proc.result,
        decoder,
      )
      const frameMidPixels = await sampleBestRotatedFrame(
        canvas,
        frameMidSize.width,
        frameMidSize.height,
        frame1Pixels,
      )

      const frameLateSize = await waitFrameOrExit(
        "wink-gears continuous late frame",
        compositor.waitForFrame(GEARS_CONTINUOUS_LATE_FRAME),
        proc.result,
        decoder,
      )
      const frameLatePixels = await sampleBestRotatedFrame(
        canvas,
        frameLateSize.width,
        frameLateSize.height,
        frameMidPixels,
      )

      compositor.sendCloseWithNextFrame()
      const result = await proc.result

      return {
        exitCode: result.exit?.kind === "exited" ? result.exit.code : -1,
        stdout: decoder.decode(result.stdout.bytes),
        stderr: decoder.decode(result.stderr.bytes),
        frame1Size,
        frameMidSize,
        frameLateSize,
        frame1LitPixels: countLitPixels(frame1Pixels),
        frameMidLitPixels: countLitPixels(frameMidPixels),
        frameLateLitPixels: countLitPixels(frameLatePixels),
        frame1ToMidDiffPixels: countDiffPixels(frame1Pixels, frameMidPixels),
        frameMidToLateDiffPixels: countDiffPixels(frameMidPixels, frameLatePixels),
      }
    },
    { autoFrameCallbacks: true },
  )
}

function runGearsResizeBurstWindow(
  runtime: Runtime,
  display: RuntimeDisplay,
  net: RuntimeNetwork,
  decoder: TextDecoder,
): Promise<WinkE2eOutput["gearsResizeBurst"]> {
  return withWaylandWindow(
    runtime,
    display,
    net,
    "wayland-gears-burst",
    async ({ canvas, session, compositor }) => {
      const proc = runtime.spawn("/bin/wink-gears", ["/bin/wink-gears"], {
        graphics: session,
        env: { XDG_RUNTIME_DIR: "/run", WAYLAND_DISPLAY: "wayland-gears-burst" },
      })

      const frame1Size = await waitFrameOrExit(
        "wink-gears resize burst frame 1",
        compositor.waitForFrame(1),
        proc.result,
        decoder,
      )
      const frame1Pixels = await waitPresentedCanvas(canvas, frame1Size.width, frame1Size.height)
      const bindAttemptsBeforeBurst = compositor.getBindAttempts()

      compositor.sendResize(GEARS_BURST_STEP1_W, GEARS_BURST_STEP1_H)
      compositor.sendResize(GEARS_BURST_STEP2_W, GEARS_BURST_STEP2_H)
      compositor.sendResize(GEARS_BURST_FINAL_W, GEARS_BURST_FINAL_H)

      /* Release frame 1's held callback during rebind: resized frame 2 must retire the
       * stale callback and commit its own fresh frame callback so animation never stalls. */
      await waitBindOrExit(
        "wink-gears resize burst rebind",
        compositor.waitForBindAttempt(bindAttemptsBeforeBurst + 1),
        proc.result,
        decoder,
      )
      compositor.flushFrameCallbacks()

      const frame2Size = await waitFrameOrExit(
        "wink-gears resize burst frame 2",
        compositor.waitForFrame(2),
        proc.result,
        decoder,
      )
      const frame2Pixels = await waitPresentedCanvas(canvas, frame2Size.width, frame2Size.height)
      const bindAttemptsAfterBurst = compositor.getBindAttempts()

      /* Continue animating at the resized dimensions via frame callbacks only (no ping/resize). */
      await waitMs(GEARS_PING_STEP_DELAY_MS)
      compositor.flushFrameCallbacks()
      const frame3Size = await waitFrameOrExit(
        "wink-gears resize burst post-rebind frame 3",
        compositor.waitForFrame(3),
        proc.result,
        decoder,
      )
      const frame3Pixels = await waitPresentedCanvas(canvas, frame3Size.width, frame3Size.height)

      await waitMs(GEARS_PING_STEP_DELAY_MS)
      compositor.flushFrameCallbacks()
      const frame4Size = await waitFrameOrExit(
        "wink-gears resize burst post-rebind frame 4",
        compositor.waitForFrame(4),
        proc.result,
        decoder,
      )
      const frame4Pixels = await waitPresentedCanvas(
        canvas,
        frame4Size.width,
        frame4Size.height,
        frame2Pixels,
      )

      compositor.sendClose()
      const result = await proc.result

      return {
        exitCode: result.exit?.kind === "exited" ? result.exit.code : -1,
        stdout: decoder.decode(result.stdout.bytes),
        stderr: decoder.decode(result.stderr.bytes),
        frame1Size,
        frame2Size,
        frame3Size,
        frame4Size,
        frame1LitPixels: countLitPixels(frame1Pixels),
        frame2LitPixels: countLitPixels(frame2Pixels),
        frame3LitPixels: countLitPixels(frame3Pixels),
        frame4LitPixels: countLitPixels(frame4Pixels),
        frame2To4DiffPixels: countDiffPixels(frame2Pixels, frame4Pixels),
        bindAttemptsBeforeBurst,
        bindAttemptsAfterBurst,
      }
    },
  )
}

function runSceneWindow(
  runtime: Runtime,
  display: RuntimeDisplay,
  net: RuntimeNetwork,
  decoder: TextDecoder,
): Promise<WinkE2eOutput["scene"]> {
  return withWaylandWindow(
    runtime,
    display,
    net,
    "wayland-scene",
    async ({ canvas, session, compositor }) => {
      const proc = runtime.spawn("/bin/wink-gl33-scene", ["/bin/wink-gl33-scene"], {
        graphics: session,
        env: { XDG_RUNTIME_DIR: "/run", WAYLAND_DISPLAY: "wayland-scene" },
      })

      const frame1Size = await waitFrameOrExit(
        "wink-gl33-scene frame 1",
        compositor.waitForFrame(1),
        proc.result,
        decoder,
      )
      const pixels = await waitPresentedCanvas(canvas, frame1Size.width, frame1Size.height)
      const leftPixel = samplePixel(
        pixels,
        canvas.width,
        Math.floor(canvas.width / 4),
        Math.floor(canvas.height / 2),
      )
      const rightPixel = samplePixel(
        pixels,
        canvas.width,
        Math.floor((canvas.width * 3) / 4),
        Math.floor(canvas.height / 2),
      )
      const cornerPixel = samplePixel(pixels, canvas.width, SCENE_CORNER_COORD, SCENE_CORNER_COORD)
      const litPixels = countLitPixels(pixels)

      compositor.sendClose()
      const result = await proc.result

      return {
        exitCode: result.exit?.kind === "exited" ? result.exit.code : -1,
        stdout: decoder.decode(result.stdout.bytes),
        stderr: decoder.decode(result.stderr.bytes),
        frame1Size,
        leftPixel,
        rightPixel,
        cornerPixel,
        litPixels,
      }
    },
  )
}

function waitBindOrExit(
  label: string,
  bindPromise: Promise<void>,
  exitPromise: Promise<{
    readonly stdout: { readonly bytes: Uint8Array }
    readonly stderr: { readonly bytes: Uint8Array }
  }>,
  decoder: TextDecoder,
): Promise<void> {
  return Promise.race([
    bindPromise.then(() => ({ kind: RACE_KIND.FRAME })),
    exitPromise.then((res) => ({ kind: RACE_KIND.EXIT, res })),
  ]).then((winner) => {
    if (winner.kind !== RACE_KIND.EXIT) return
    throw new Error(
      `${label} exited early:\nstdout: ${decoder.decode(winner.res.stdout.bytes)}\nstderr: ${decoder.decode(winner.res.stderr.bytes)}`,
    )
  })
}

function runLifecycleWindow(
  runtime: Runtime,
  display: RuntimeDisplay,
  net: RuntimeNetwork,
  decoder: TextDecoder,
): Promise<WinkE2eOutput["lifecycle"]> {
  const FAIL_REBIND_ATTEMPT = 2
  const SAME_SIZE_REVOKED_REBIND_ATTEMPT = 5
  return withWaylandWindow(
    runtime,
    display,
    net,
    "wayland-lifecycle",
    async ({ canvas, session, compositor }) => {
      const proc = runtime.spawn("/bin/wink-lifecycle-test", ["/bin/wink-lifecycle-test"], {
        graphics: session,
        env: { XDG_RUNTIME_DIR: "/run", WAYLAND_DISPLAY: "wayland-lifecycle" },
      })

      const frame1Size = await waitFrameOrExit(
        "wink-lifecycle-test frame 1",
        compositor.waitForFrame(1),
        proc.result,
        decoder,
      )
      const frame1Pixels = await waitPresentedCanvas(canvas, frame1Size.width, frame1Size.height)
      compositor.sendPing()

      const frame2Size = await waitFrameOrExit(
        "wink-lifecycle-test frame 2",
        compositor.waitForFrame(2),
        proc.result,
        decoder,
      )
      const frame2Pixels = await waitPresentedCanvas(canvas, frame2Size.width, frame2Size.height)

      /* (a) Revoke with Reason.Resized BEFORE wink_swap_buffers without prior wink_surface_resize. */
      await compositor.revokeBinding(WAYLAND_REVOKE_REASON.RESIZED)
      compositor.sendPing()
      const frame3Size = await waitFrameOrExit(
        "wink-lifecycle-test frame 3 (swap rebind)",
        compositor.waitForFrame(3),
        proc.result,
        decoder,
      )
      const frame3Pixels = await waitPresentedCanvas(
        canvas,
        frame3Size.width,
        frame3Size.height,
        frame2Pixels,
      )
      const frame3CenterPixel = samplePixel(
        frame3Pixels,
        frame3Size.width,
        Math.floor(frame3Size.width / 2),
        Math.floor(frame3Size.height / 2),
      )
      const bindAttemptsAfterFrame3 = compositor.getBindAttempts()

      /* (b) Revoke with Reason.Resized followed by same-size wink_surface_resize:
       *     bind attempt 5 must arrive from wink_surface_resize BEFORE ping unlocks swap. */
      await compositor.revokeBinding(WAYLAND_REVOKE_REASON.RESIZED)
      compositor.sendPing()
      await waitBindOrExit(
        "wink-lifecycle-test same-size revoked rebind",
        compositor.waitForBindAttempt(SAME_SIZE_REVOKED_REBIND_ATTEMPT),
        proc.result,
        decoder,
      )
      compositor.sendPing()
      const frame4Size = await waitFrameOrExit(
        "wink-lifecycle-test frame 4 (same-size revoked resize)",
        compositor.waitForFrame(4),
        proc.result,
        decoder,
      )
      const frame4Pixels = await waitPresentedCanvas(
        canvas,
        frame4Size.width,
        frame4Size.height,
        frame3Pixels,
      )
      const frame4CenterPixel = samplePixel(
        frame4Pixels,
        frame4Size.width,
        Math.floor(frame4Size.width / 2),
        Math.floor(frame4Size.height / 2),
      )
      const bindAttemptsAfterFrame4 = compositor.getBindAttempts()

      compositor.sendClose()
      const result = await proc.result

      return {
        exitCode: result.exit?.kind === "exited" ? result.exit.code : -1,
        stdout: decoder.decode(result.stdout.bytes),
        stderr: decoder.decode(result.stderr.bytes),
        frame1Size,
        frame2Size,
        frame3Size,
        frame4Size,
        frame1LitPixels: countLitPixels(frame1Pixels),
        frame2LitPixels: countLitPixels(frame2Pixels),
        frame3LitPixels: countLitPixels(frame3Pixels),
        frame4LitPixels: countLitPixels(frame4Pixels),
        frame3CenterPixel,
        frame4CenterPixel,
        bindAttemptsAfterFrame3,
        bindAttemptsAfterFrame4,
      }
    },
    { failBindAttempt: FAIL_REBIND_ATTEMPT },
  )
}

function runFatalRevokeCase(
  runtime: Runtime,
  display: RuntimeDisplay,
  net: RuntimeNetwork,
  decoder: TextDecoder,
  socketName: string,
  reason: WaylandRevokeReason,
): Promise<FatalRevokeCaseOutput> {
  return withWaylandWindow(
    runtime,
    display,
    net,
    socketName,
    async ({ canvas, session, compositor }) => {
      const proc = runtime.spawn("/bin/wink-lifecycle-test", ["fatal-revoke"], {
        graphics: session,
        env: { XDG_RUNTIME_DIR: "/run", WAYLAND_DISPLAY: socketName },
      })

      const frame1Size = await waitFrameOrExit(
        `${socketName} frame 1`,
        compositor.waitForFrame(1),
        proc.result,
        decoder,
      )
      const frame1Pixels = await waitPresentedCanvas(canvas, frame1Size.width, frame1Size.height)
      const bindAttemptsBeforeRevoke = compositor.getBindAttempts()

      await compositor.revokeBinding(reason)
      compositor.sendPing()
      await waitBindOrExit(`${socketName} pong 1`, compositor.waitForPong(1), proc.result, decoder)
      compositor.sendPing()
      await waitBindOrExit(`${socketName} pong 2`, compositor.waitForPong(2), proc.result, decoder)
      const bindAttemptsAfterRevoke = compositor.getBindAttempts()

      compositor.sendClose()
      const result = await proc.result

      return {
        exitCode: result.exit?.kind === "exited" ? result.exit.code : -1,
        stdout: decoder.decode(result.stdout.bytes),
        stderr: decoder.decode(result.stderr.bytes),
        frame1Size,
        frame1LitPixels: countLitPixels(frame1Pixels),
        bindAttemptsBeforeRevoke,
        bindAttemptsAfterRevoke,
      }
    },
  )
}

async function runOffscreenGuest(
  runtime: Runtime,
  display: RuntimeDisplay,
  binPath: string,
  args: readonly string[],
  decoder: TextDecoder,
): Promise<GuestOutput> {
  const session = display.createGraphicsSession(() => {})
  const run = await runtime.run(binPath, args, {
    graphics: session,
    env: { MESA_LOG_LEVEL: "debug" },
  })
  return {
    exitCode: run.exit?.kind === "exited" ? run.exit.code : -1,
    stdout: decoder.decode(run.stdout.bytes),
    stderr: decoder.decode(run.stderr.bytes),
  }
}

function runThreadedWindow(
  runtime: Runtime,
  display: RuntimeDisplay,
  net: RuntimeNetwork,
  decoder: TextDecoder,
): Promise<WinkE2eOutput["threaded"]> {
  return withWaylandWindow(
    runtime,
    display,
    net,
    "wayland-threaded",
    async ({ canvas, session, compositor }) => {
      const proc = runtime.spawn("/bin/wink-threaded-test", ["/bin/wink-threaded-test"], {
        graphics: session,
        env: { XDG_RUNTIME_DIR: "/run", WAYLAND_DISPLAY: "wayland-threaded" },
      })

      const frame1Size = await waitFrameOrExit(
        "wink-threaded frame 1 (Thread A)",
        compositor.waitForFrame(1),
        proc.result,
        decoder,
      )
      const frame1Pixels = await waitPresentedCanvas(canvas, frame1Size.width, frame1Size.height)
      const frame1CenterPixel = samplePixel(
        frame1Pixels,
        frame1Size.width,
        Math.floor(frame1Size.width / 2),
        Math.floor(frame1Size.height / 2),
      )

      compositor.sendPing()
      const frame2Size = await waitFrameOrExit(
        "wink-threaded frame 2 (Thread B handoff)",
        compositor.waitForFrame(2),
        proc.result,
        decoder,
      )
      const frame2Pixels = await waitPresentedCanvas(
        canvas,
        frame2Size.width,
        frame2Size.height,
        frame1Pixels,
      )
      const frame2CenterPixel = samplePixel(
        frame2Pixels,
        frame2Size.width,
        Math.floor(frame2Size.width / 2),
        Math.floor(frame2Size.height / 2),
      )

      compositor.sendPing()
      const frame3Size = await waitFrameOrExit(
        "wink-threaded frame 3 (Main after sibling exit)",
        compositor.waitForFrame(3),
        proc.result,
        decoder,
      )
      const frame3Pixels = await waitPresentedCanvas(
        canvas,
        frame3Size.width,
        frame3Size.height,
        frame2Pixels,
      )
      const frame3CenterPixel = samplePixel(
        frame3Pixels,
        frame3Size.width,
        Math.floor(frame3Size.width / 2),
        Math.floor(frame3Size.height / 2),
      )

      compositor.sendClose()
      const result = await proc.result

      return {
        exitCode: result.exit?.kind === "exited" ? result.exit.code : -1,
        stdout: decoder.decode(result.stdout.bytes),
        stderr: decoder.decode(result.stderr.bytes),
        frame1Size,
        frame2Size,
        frame3Size,
        frame1CenterPixel,
        frame2CenterPixel,
        frame3CenterPixel,
      }
    },
  )
}

function createE2eRuntime(
  filesystem: NonNullable<Parameters<typeof createRuntime>[0]>["filesystem"],
  preparedReceipts: readonly PreparedReceipt[],
): Runtime {
  return createRuntime({
    workers: {
      fs: new URL("/workers/fs.js", location.origin),
      processOwner: new URL("/workers/process-owner.js", location.origin),
      preview1: new URL("/workers/preview1.js", location.origin),
      notification: new URL("/workers/notification.js", location.origin),
      display: new URL("/workers/display.js", location.origin),
    },
    filesystem,
    preparedReceipts,
  })
}

async function runWinkE2e(): Promise<WinkE2eOutput> {
  const threadedReceipt = await fetchReceipt("/wasm/wink-threaded-test.receipt.json")
  const mipCentreReceipt = await fetchReceipt("/wasm/wink-mip-centre-threaded-test.receipt.json")
  const runtime = createE2eRuntime({ storage: "memory" }, [threadedReceipt, mipCentreReceipt])

  try {
    await runtime.filesystem.mkdirp("/bin")
    await runtime.filesystem.mkdirp("/run")
    const [
      lifecycleBytes,
      smokeBytes,
      capsBytes,
      wgslCacheTestBytes,
      wgslNamesTestBytes,
      gearsBytes,
      sceneBytes,
      threadedBytes,
      lastFrameBytes,
      mipCentreBytes,
      mipCentreThreadedBytes,
    ] = await Promise.all([
      fetchWasm("/wasm/wink-lifecycle-test.wasm"),
      fetchWasm("/wasm/wink_smoke.wasm"),
      fetchWasm("/wasm/wink-blender-caps.wasm"),
      fetchWasm("/wasm/wink-wgsl-cache-test.wasm"),
      fetchWasm("/wasm/wink-wgsl-names-test.wasm"),
      fetchWasm("/wasm/wink-gears.wasm"),
      fetchWasm("/wasm/wink-gl33-scene.wasm"),
      fetchWasm("/wasm/wink-threaded-test.wasm"),
      fetchWasm("/wasm/wink-last-frame-test.wasm"),
      fetchWasm("/wasm/wink-mip-centre-test.wasm"),
      fetchWasm("/wasm/wink-mip-centre-threaded-test.wasm"),
    ])
    await Promise.all([
      runtime.filesystem.writeFile("/bin/wink-lifecycle-test", lifecycleBytes, { mode: 0o755 }),
      runtime.filesystem.writeFile("/bin/wink-smoke", smokeBytes, { mode: 0o755 }),
      runtime.filesystem.writeFile("/bin/wink-blender-caps", capsBytes, { mode: 0o755 }),
      runtime.filesystem.writeFile("/bin/wink-wgsl-cache-test", wgslCacheTestBytes, {
        mode: 0o755,
      }),
      runtime.filesystem.writeFile("/bin/wink-wgsl-names-test", wgslNamesTestBytes, {
        mode: 0o755,
      }),
      runtime.filesystem.writeFile("/bin/wink-gears", gearsBytes, { mode: 0o755 }),
      runtime.filesystem.writeFile("/bin/wink-gl33-scene", sceneBytes, { mode: 0o755 }),
      runtime.filesystem.writeFile("/bin/wink-threaded-test", threadedBytes, { mode: 0o755 }),
      runtime.filesystem.writeFile("/bin/wink-last-frame-test", lastFrameBytes, { mode: 0o755 }),
      runtime.filesystem.writeFile("/bin/wink-mip-centre-test", mipCentreBytes, { mode: 0o755 }),
      runtime.filesystem.writeFile("/bin/wink-mip-centre-threaded-test", mipCentreThreadedBytes, {
        mode: 0o755,
      }),
    ])

    const display = await runtime.display()
    const net = await runtime.network()
    const decoder = new TextDecoder()

    /* 0. Real WASI lifecycle regression checks (external device, bounds, latched device loss). */
    const lifecycleExt = await runOffscreenGuest(
      runtime,
      display,
      "/bin/wink-lifecycle-test",
      ["external-device"],
      decoder,
    )
    const lifecycle = await runLifecycleWindow(runtime, display, net, decoder)
    const fatalGrantRevoked = await runFatalRevokeCase(
      runtime,
      display,
      net,
      decoder,
      "wayland-fatal-grant",
      WAYLAND_REVOKE_REASON.GRANT_REVOKED,
    )
    const fatalSurfaceLost = await runFatalRevokeCase(
      runtime,
      display,
      net,
      decoder,
      "wayland-fatal-lost",
      WAYLAND_REVOKE_REASON.SURFACE_LOST,
    )

    /* 1. Upstream wink_smoke suite (both passes: native compression + CPU-decoded). */
    const smoke = await runOffscreenGuest(runtime, display, "/bin/wink-smoke", [], decoder)
    const blenderCaps = await runOffscreenGuest(
      runtime,
      display,
      "/bin/wink-blender-caps",
      [],
      decoder,
    )
    const wgslCacheTest = await runOffscreenGuest(
      runtime,
      display,
      "/bin/wink-wgsl-cache-test",
      [],
      decoder,
    )
    const wgslNamesTest = await runOffscreenGuest(
      runtime,
      display,
      "/bin/wink-wgsl-names-test",
      [],
      decoder,
    )

    const mipCentreTest = await runOffscreenGuest(
      runtime,
      display,
      "/bin/wink-mip-centre-test",
      [],
      decoder,
    )
    const mipCentreThreadedTest = await runOffscreenGuest(
      runtime,
      display,
      "/bin/wink-mip-centre-threaded-test",
      [],
      decoder,
    )

    /* 2. Animated 3D gears on GLES 3.0: deterministic ping/resize, continuous frame callback, and resize burst coalescing. */
    const gears = await runGearsWindow(runtime, display, net, decoder)
    const gearsContinuous = await runGearsContinuousWindow(runtime, display, net, decoder)
    const gearsResizeBurst = await runGearsResizeBurstWindow(runtime, display, net, decoder)

    /* 3. GL 3.2 Core lit 3D scene + offscreen FBO + GL_R32UI integer picking + Wayland present. */
    const scene = await runSceneWindow(runtime, display, net, decoder)

    /* 4. Multi-threaded Wink OpenGL 3.2 Core (W3-B qualification gates). */
    const threaded = await runThreadedWindow(runtime, display, net, decoder)

    /* 5. The last frame a program swaps stays in its window. */
    const lastFrame = await runLastFrameCases(runtime, (socketName, run) =>
      withWaylandWindow(runtime, display, net, socketName, run),
    )

    return {
      lifecycleExt,
      lifecycle,
      fatalGrantRevoked,
      fatalSurfaceLost,
      smoke,
      blenderCaps,
      wgslCacheTest,
      wgslNamesTest,
      mipCentreTest,
      mipCentreThreadedTest,
      gears,
      gearsContinuous,
      gearsResizeBurst,
      scene,
      threaded,
      lastFrame,
    }
  } finally {
    await runtime.dispose()
  }
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new Uint8Array(bytes)))
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("")
}

async function listWgslCacheFiles(runtime: Runtime): Promise<WgslCacheFileState[]> {
  const entries = await runtime.filesystem.listFiles(WGSL_CACHE_DIR)
  const names = entries.map((entry) => entry.slice(entry.lastIndexOf("/") + 1)).toSorted()
  const files = names.map(async (name) => {
    const path = `${WGSL_CACHE_DIR}/${name}`
    const stat = await runtime.filesystem.stat(path)
    const bytes = await runtime.filesystem.readFile(path)
    if (!stat || !bytes) throw new Error(`WGSL cache file vanished: ${path}`)
    return {
      name,
      size: stat.size,
      ino: stat.ino,
      mtime: stat.mtime,
      sha256: await sha256Hex(bytes),
    }
  })
  return Promise.all(files)
}

function launchGearsToFirstFrame(
  runtime: Runtime,
  display: RuntimeDisplay,
  net: RuntimeNetwork,
  decoder: TextDecoder,
): Promise<Omit<WgslCacheRunOutput, "cacheFiles">> {
  return withWaylandWindow(runtime, display, net, WGSL_CACHE_SOCKET, async (ctx) => {
    const startedAt = performance.now()
    const proc = runtime.spawn("/bin/wink-gears", ["/bin/wink-gears"], {
      graphics: ctx.session,
      env: { XDG_RUNTIME_DIR: "/run", WAYLAND_DISPLAY: WGSL_CACHE_SOCKET, HOME: WGSL_CACHE_HOME },
    })
    const frame1Size = await waitFrameOrExit(
      "wink-gears (WGSL cache) frame 1",
      ctx.compositor.waitForFrame(1),
      proc.result,
      decoder,
    )
    const firstFrameMs = performance.now() - startedAt
    const pixels = await waitPresentedCanvas(ctx.canvas, frame1Size.width, frame1Size.height)
    ctx.compositor.sendClose()
    const result = await proc.result
    return {
      exitCode: result.exit?.kind === "exited" ? result.exit.code : -1,
      stdout: decoder.decode(result.stdout.bytes),
      stderr: decoder.decode(result.stderr.bytes),
      firstFrameMs,
      firstFrameLitPixels: countLitPixels(pixels),
    }
  })
}

/* One page load: gears against the OPFS workspace `workspace`, whose cache the previous load left. */
async function runWinkWgslCacheRun(workspace: string): Promise<WgslCacheRunOutput> {
  const runtime = createE2eRuntime({ storage: "opfs", name: workspace }, [])
  try {
    await runtime.filesystem.mkdirp("/bin")
    await runtime.filesystem.mkdirp("/run")
    await runtime.filesystem.mkdirp(WGSL_CACHE_HOME)
    await runtime.filesystem.writeFile(
      "/bin/wink-gears",
      await fetchWasm("/wasm/wink-gears.wasm"),
      {
        mode: 0o755,
      },
    )
    const display = await runtime.display()
    const net = await runtime.network()
    const run = await launchGearsToFirstFrame(runtime, display, net, new TextDecoder())
    return { ...run, cacheFiles: await listWgslCacheFiles(runtime) }
  } finally {
    await runtime.dispose()
  }
}

Object.assign(globalThis, {
  __runWinkE2e: runWinkE2e,
  __runWinkWgslCacheRun: runWinkWgslCacheRun,
})
