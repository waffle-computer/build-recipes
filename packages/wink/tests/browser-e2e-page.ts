import { createRuntime, type DisplayGpuClient } from "@waffle-os/runtime"
import { startWinkWaylandCompositor } from "./wayland-compositor.ts"

export interface WinkE2eOutput {
  readonly smoke: {
    readonly exitCode: number
    readonly stdout: string
    readonly stderr: string
  }
  readonly gears: {
    readonly exitCode: number
    readonly stdout: string
    readonly stderr: string
    readonly frame1Size: { readonly width: number; readonly height: number }
    readonly frame2Size: { readonly width: number; readonly height: number }
    readonly frame3Size: { readonly width: number; readonly height: number }
    readonly frame4Size: { readonly width: number; readonly height: number }
    readonly frame5Size: { readonly width: number; readonly height: number }
    readonly frame1LitPixels: number
    readonly frame2LitPixels: number
    readonly frame1To2DiffPixels: number
    readonly frame3LitPixels: number
    readonly frame4LitPixels: number
    readonly frame4To5DiffPixels: number
  }
  readonly scene: {
    readonly exitCode: number
    readonly stdout: string
    readonly stderr: string
    readonly frame1Size: { readonly width: number; readonly height: number }
    readonly leftPixel: readonly number[]
    readonly rightPixel: readonly number[]
    readonly cornerPixel: readonly number[]
    readonly litPixels: number
  }
}

const GEAR_BG_THRESHOLD = 48
const DIFF_CHANNEL_THRESHOLD = 12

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

async function waitPresentedCanvas(
  canvas: HTMLCanvasElement,
  expectedWidth: number,
  expectedHeight: number,
): Promise<Uint8ClampedArray> {
  for (let i = 0; i < 30; i += 1) {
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

async function runGearsWindow(
  runtime: ReturnType<typeof createRuntime>,
  display: Awaited<ReturnType<ReturnType<typeof createRuntime>["display"]>>,
  net: Awaited<ReturnType<ReturnType<typeof createRuntime>["network"]>>,
  decoder: TextDecoder,
): Promise<WinkE2eOutput["gears"]> {
  const canvas = document.createElement("canvas")
  canvas.width = 256
  canvas.height = 256
  document.body.appendChild(canvas)
  const displaySurface = display.createSurface(canvas)

  let resolveClient!: (client: DisplayGpuClient) => void
  const clientPromise = new Promise<DisplayGpuClient>((resolve) => {
    resolveClient = resolve
  })
  const session = display.createGraphicsSession((client) => resolveClient(client))

  const runDir = await runtime.filesystem.directoryHandle("/run")
  let listener
  try {
    listener = await net.listenLocal({
      directory: runDir.handle,
      name: "wayland-gears",
      credentials: { pid: 0, uid: 1000, gid: 1000 },
    })
  } finally {
    runDir.release()
  }

  const compositor = startWinkWaylandCompositor(listener, displaySurface, () => clientPromise)
  const proc = runtime.spawn("/bin/wink-gears", ["/bin/wink-gears"], {
    graphics: session,
    env: { XDG_RUNTIME_DIR: "/run", WAYLAND_DISPLAY: "wayland-gears" },
  })

  const waitFrameOrExit = async (frameNum: number) => {
    const winner = await Promise.race([
      compositor.waitForFrame(frameNum).then((info) => ({ kind: "frame" as const, info })),
      proc.result.then((res) => ({ kind: "exit" as const, res })),
    ])
    if (winner.kind === "exit") {
      throw new Error(
        `wink-gears exited before frame ${frameNum}:\nstdout: ${decoder.decode(winner.res.stdout.bytes)}\nstderr: ${decoder.decode(winner.res.stderr.bytes)}`,
      )
    }
    return winner.info
  }

  const frame1Size = await waitFrameOrExit(1)
  const frame1Pixels = await waitPresentedCanvas(canvas, frame1Size.width, frame1Size.height)

  compositor.sendPing()
  const frame2Size = await waitFrameOrExit(2)
  const frame2Pixels = await waitPresentedCanvas(canvas, frame2Size.width, frame2Size.height)

  compositor.sendResize(192, 160)
  const frame3Size = await waitFrameOrExit(3)
  const frame3Pixels = await waitPresentedCanvas(canvas, frame3Size.width, frame3Size.height)

  compositor.sendResize(320, 240)
  const frame4Size = await waitFrameOrExit(4)
  const frame4Pixels = await waitPresentedCanvas(canvas, frame4Size.width, frame4Size.height)

  compositor.sendPing()
  const frame5Size = await waitFrameOrExit(5)
  const frame5Pixels = await waitPresentedCanvas(canvas, frame5Size.width, frame5Size.height)

  compositor.sendClose()
  const result = await proc.result
  await compositor.close()
  displaySurface.dispose()
  canvas.remove()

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
}

async function runSceneWindow(
  runtime: ReturnType<typeof createRuntime>,
  display: Awaited<ReturnType<ReturnType<typeof createRuntime>["display"]>>,
  net: Awaited<ReturnType<ReturnType<typeof createRuntime>["network"]>>,
  decoder: TextDecoder,
): Promise<WinkE2eOutput["scene"]> {
  const canvas = document.createElement("canvas")
  canvas.width = 256
  canvas.height = 256
  document.body.appendChild(canvas)
  const displaySurface = display.createSurface(canvas)

  let resolveClient!: (client: DisplayGpuClient) => void
  const clientPromise = new Promise<DisplayGpuClient>((resolve) => {
    resolveClient = resolve
  })
  const session = display.createGraphicsSession((client) => resolveClient(client))

  const runDir = await runtime.filesystem.directoryHandle("/run")
  let listener
  try {
    listener = await net.listenLocal({
      directory: runDir.handle,
      name: "wayland-scene",
      credentials: { pid: 0, uid: 1000, gid: 1000 },
    })
  } finally {
    runDir.release()
  }

  const compositor = startWinkWaylandCompositor(listener, displaySurface, () => clientPromise)
  const proc = runtime.spawn("/bin/wink-gl33-scene", ["/bin/wink-gl33-scene"], {
    graphics: session,
    env: { XDG_RUNTIME_DIR: "/run", WAYLAND_DISPLAY: "wayland-scene" },
  })

  const winner = await Promise.race([
    compositor.waitForFrame(1).then((info) => ({ kind: "frame" as const, info })),
    proc.result.then((res) => ({ kind: "exit" as const, res })),
  ])
  if (winner.kind === "exit") {
    throw new Error(
      `wink-gl33-scene exited before frame 1:\nstdout: ${decoder.decode(winner.res.stdout.bytes)}\nstderr: ${decoder.decode(winner.res.stderr.bytes)}`,
    )
  }
  const pixels = await waitPresentedCanvas(canvas, winner.info.width, winner.info.height)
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
  const cornerPixel = samplePixel(pixels, canvas.width, 4, 4)
  const litPixels = countLitPixels(pixels)

  compositor.sendClose()
  const result = await proc.result
  await compositor.close()
  displaySurface.dispose()
  canvas.remove()

  return {
    exitCode: result.exit?.kind === "exited" ? result.exit.code : -1,
    stdout: decoder.decode(result.stdout.bytes),
    stderr: decoder.decode(result.stderr.bytes),
    frame1Size: winner.info,
    leftPixel,
    rightPixel,
    cornerPixel,
    litPixels,
  }
}

async function runWinkE2e(): Promise<WinkE2eOutput> {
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

  try {
    await runtime.filesystem.mkdirp("/bin")
    await runtime.filesystem.mkdirp("/run")
    const [smokeBytes, gearsBytes, sceneBytes] = await Promise.all([
      fetchWasm("/wasm/wink_smoke.wasm"),
      fetchWasm("/wasm/wink-gears.wasm"),
      fetchWasm("/wasm/wink-gl33-scene.wasm"),
    ])
    await Promise.all([
      runtime.filesystem.writeFile("/bin/wink-smoke", smokeBytes, { mode: 0o755 }),
      runtime.filesystem.writeFile("/bin/wink-gears", gearsBytes, { mode: 0o755 }),
      runtime.filesystem.writeFile("/bin/wink-gl33-scene", sceneBytes, { mode: 0o755 }),
    ])

    const display = await runtime.display()
    const net = await runtime.network()
    const decoder = new TextDecoder()

    /* 1. Upstream wink_smoke suite (both passes: native compression + CPU-decoded). */
    const smokeSession = display.createGraphicsSession(() => {})
    const smokeRun = await runtime.run("/bin/wink-smoke", ["/bin/wink-smoke"], {
      graphics: smokeSession,
    })
    const smoke = {
      exitCode: smokeRun.exit?.kind === "exited" ? smokeRun.exit.code : -1,
      stdout: decoder.decode(smokeRun.stdout.bytes),
      stderr: decoder.decode(smokeRun.stderr.bytes),
    }

    /* 2. Animated 3D gears on GLES 3.0 in Wayland xdg_toplevel + shrink/regrow resize. */
    const gears = await runGearsWindow(runtime, display, net, decoder)

    /* 3. GL 3.2 Core lit 3D scene + offscreen FBO + GL_R32UI integer picking + Wayland present. */
    const scene = await runSceneWindow(runtime, display, net, decoder)

    return { smoke, gears, scene }
  } finally {
    await runtime.dispose()
  }
}

Object.assign(globalThis, { __runWinkE2e: runWinkE2e })
