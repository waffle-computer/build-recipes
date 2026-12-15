import { createRuntime, type DisplayGpuClient } from "@waffle-os/runtime"
import { startMiniWaylandCompositor } from "./browser-e2e-wayland.ts"

interface BrowserE2eResult {
  readonly headless: {
    readonly exitCode: number
    readonly stdout: string
    readonly stderr: string
  }
  readonly wayland: {
    readonly exitCode: number
    readonly stdout: string
    readonly stderr: string
    readonly frame1Size: { readonly width: number; readonly height: number }
    readonly frame1CenterPixel: readonly number[]
    readonly frame1CornerPixel: readonly number[]
    readonly frame2Size: { readonly width: number; readonly height: number }
    readonly frame2CenterPixel: readonly number[]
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

function waitAnimationFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()))
}

async function fetchWasm(url: string): Promise<Uint8Array> {
  const response = await fetch(url)
  if (!response.ok) throw new Error(`Failed to fetch ${url}: HTTP ${response.status}`)
  return new Uint8Array(await response.arrayBuffer())
}

async function runE2e(): Promise<BrowserE2eResult> {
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
    const [demoBytes, waylandBytes] = await Promise.all([
      fetchWasm("/wasm/wgpu_demo.wasm"),
      fetchWasm("/wasm/wgpu_wayland_triangle.wasm"),
    ])
    await runtime.filesystem.writeFile("/bin/wgpu-demo", demoBytes, { mode: 0o755 })
    await runtime.filesystem.writeFile("/bin/wgpu-wayland", waylandBytes, { mode: 0o755 })

    const display = await runtime.display()
    const decoder = new TextDecoder()

    /* 1. Headless C webgpu.h triangle RGBA readback + compute + >1MiB multi-slice readback */
    const headlessSession = display.createGraphicsSession(() => {})
    const headlessRun = await runtime.run("/bin/wgpu-demo", ["/bin/wgpu-demo"], {
      graphics: headlessSession,
    })
    const headlessResult = {
      exitCode: headlessRun.exit?.kind === "exited" ? headlessRun.exit.code : -1,
      stdout: decoder.decode(headlessRun.stdout.bytes),
      stderr: decoder.decode(headlessRun.stderr.bytes),
    }

    /* 2. Real Wayland C webgpu.h triangle + initial 0x0 configure + live resize rebind */
    const canvas = document.createElement("canvas")
    canvas.width = 128
    canvas.height = 128
    document.body.appendChild(canvas)
    const displaySurface = display.createSurface(canvas)

    let resolveClient!: (client: DisplayGpuClient) => void
    const clientPromise = new Promise<DisplayGpuClient>((resolve) => {
      resolveClient = resolve
    })
    const waylandSession = display.createGraphicsSession((client) => {
      resolveClient(client)
    })

    const runDir = await runtime.filesystem.directoryHandle("/run")
    const net = await runtime.network()
    let listener
    try {
      listener = await net.listenLocal({
        directory: runDir.handle,
        name: "wayland-0",
        credentials: { pid: 0, uid: 1000, gid: 1000 },
      })
    } finally {
      runDir.release()
    }

    const compositor = startMiniWaylandCompositor(listener, displaySurface, () => clientPromise)
    const proc = runtime.spawn("/bin/wgpu-wayland", ["/bin/wgpu-wayland"], {
      graphics: waylandSession,
      env: { XDG_RUNTIME_DIR: "/run", WAYLAND_DISPLAY: "wayland-0" },
    })

    const waitFrameOrExit = async (frameNum: number) => {
      const winner = await Promise.race([
        compositor.waitForFrame(frameNum).then((info) => ({ kind: "frame" as const, info })),
        proc.result.then((res) => ({ kind: "exit" as const, res })),
      ])
      if (winner.kind === "exit") {
        throw new Error(
          `wgpu-wayland exited before frame ${frameNum}: ${decoder.decode(winner.res.stderr.bytes)}`,
        )
      }
      return winner.info
    }

    const frame1Size = await waitFrameOrExit(1)
    await waitAnimationFrame()
    const frame1CenterPixel = sampleCanvas(canvas, 64, 64)
    const frame1CornerPixel = sampleCanvas(canvas, 4, 4)

    compositor.sendResize(192, 160)
    const frame2Size = await waitFrameOrExit(2)
    await waitAnimationFrame()
    const frame2CenterPixel = sampleCanvas(canvas, 96, 80)

    compositor.sendClose()
    const waylandRun = await proc.result
    await compositor.close()
    displaySurface.dispose()

    return {
      headless: headlessResult,
      wayland: {
        exitCode: waylandRun.exit?.kind === "exited" ? waylandRun.exit.code : -1,
        stdout: decoder.decode(waylandRun.stdout.bytes),
        stderr: decoder.decode(waylandRun.stderr.bytes),
        frame1Size,
        frame1CenterPixel,
        frame1CornerPixel,
        frame2Size,
        frame2CenterPixel,
      },
    }
  } finally {
    await runtime.dispose()
  }
}

Object.assign(globalThis, { __runWebGpuSdkE2e: runE2e })
