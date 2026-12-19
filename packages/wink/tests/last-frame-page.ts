import type { Runtime, RuntimeDisplay } from "@waffle-os/runtime"
import { PageVisibility } from "./page-visibility.ts"
import { WAYLAND_REVOKE_REASON, type WinkWaylandCompositor } from "./wayland-compositor.ts"

const LAST_FRAME_PROGRAM = "/bin/wink-last-frame-test"
const SWAP_UNPACED = -1
/** More than a compositor lets one client keep, so a client that never gives one back is ended. */
const FLOOD_FRAMES = 600
const WAIT_STEP_MS = 10
const HANG_CAP_MS = 60_000
const CHANNEL_LIT = 128
const RESUME_GUEST = new TextEncoder().encode("\n")

const COLOUR = { NONE: "none", RED: "red", BLUE: "blue" } as const
type Colour = (typeof COLOUR)[keyof typeof COLOUR]

const GUEST_LINE = {
  LAST_SWAP: "LAST_SWAP",
  RETURNED: "LAST_SWAP_RETURNED",
} as const

export interface LastFrameWindow {
  readonly canvas: HTMLCanvasElement
  readonly session: ReturnType<RuntimeDisplay["createGraphicsSession"]>
  readonly compositor: WinkWaylandCompositor
}

/** Opens a window that answers on `socketName`, and takes it down after `run`. */
export type OpenLastFrameWindow = (
  socketName: string,
  run: (window: LastFrameWindow) => Promise<LastFrameOutput>,
) => Promise<LastFrameOutput>

export interface LastFrameOutput {
  readonly exitCode: number
  readonly stdout: string
  readonly stderr: string
  /** Every colour the window showed, in order. */
  readonly shown: readonly string[]
  /** The most buffers the compositor held for the program at once. */
  readonly peakBuffers: number
}

interface LastFrameCase {
  readonly interval: number
  readonly frames: number
  readonly hidden: boolean
  /** Runs once the program is about to swap its last frame. */
  readonly beforeReturn?: (window: LastFrameWindow) => Promise<void>
  /** Runs once that swap returned; the window has to end up blue unless the case closes it. */
  readonly closes: boolean
}

const LAST_FRAME_CASES = {
  interval1: { interval: 1, frames: 2, hidden: false, closes: false },
  interval0: { interval: 0, frames: 2, hidden: false, closes: false },
  unpacedFlood: { interval: SWAP_UNPACED, frames: FLOOD_FRAMES, hidden: false, closes: false },
  hiddenInterval1: { interval: 1, frames: 2, hidden: true, closes: false },
  hiddenInterval0: { interval: 0, frames: 2, hidden: true, closes: false },
  hiddenFlood: { interval: 0, frames: FLOOD_FRAMES, hidden: true, closes: false },
  closedInWait: {
    interval: 1,
    frames: 2,
    hidden: true,
    closes: true,
    beforeReturn: async ({ compositor }) => compositor.sendClose(),
  },
  lostInWait: {
    interval: 1,
    frames: 2,
    hidden: true,
    closes: true,
    beforeReturn: async ({ compositor }) => {
      compositor.sendClose()
      await compositor.revokeBinding(WAYLAND_REVOKE_REASON.SURFACE_LOST)
    },
  },
} as const satisfies Record<string, LastFrameCase>

export type LastFrameCaseName = keyof typeof LAST_FRAME_CASES
export type LastFrameOutputs = Record<LastFrameCaseName, LastFrameOutput>

function waitMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function centreColour(canvas: HTMLCanvasElement): Colour {
  const probe = new OffscreenCanvas(1, 1).getContext("2d")
  if (!probe) throw new Error("2D context unavailable")
  probe.drawImage(canvas, -Math.floor(canvas.width / 2), -Math.floor(canvas.height / 2))
  const [red, , blue] = probe.getImageData(0, 0, 1, 1).data
  if (red! > CHANNEL_LIT) return COLOUR.RED
  if (blue! > CHANNEL_LIT) return COLOUR.BLUE
  return COLOUR.NONE
}

/** Reads the window once a page frame. It never asks while the page is hidden, as nothing can
 * change then. */
class ShownColours {
  readonly seen: Colour[] = []
  #stopped = false

  constructor(private readonly canvas: HTMLCanvasElement) {
    this.#sample()
  }

  #sample(): void {
    if (this.#stopped) return
    const colour = centreColour(this.canvas)
    if (colour !== COLOUR.NONE && colour !== this.seen.at(-1)) this.seen.push(colour)
    requestAnimationFrame(() => this.#sample())
  }

  stop(): void {
    this.#stopped = true
  }
}

async function runLastFrameCase(
  runtime: Runtime,
  socketName: string,
  window: LastFrameWindow,
  visibility: PageVisibility,
  spec: LastFrameCase,
): Promise<LastFrameOutput> {
  const decoder = new TextDecoder()
  let stdout = ""
  let exitStderr: string | undefined
  const colours = new ShownColours(window.canvas)
  const resume = new TransformStream<Uint8Array, Uint8Array>()
  const proc = runtime.spawn(LAST_FRAME_PROGRAM, [String(spec.interval), String(spec.frames)], {
    graphics: window.session,
    env: { XDG_RUNTIME_DIR: "/run", WAYLAND_DISPLAY: socketName },
    stdin: resume.readable,
    stdout: {
      onChunk: (chunk) => {
        stdout += decoder.decode(chunk)
        return undefined
      },
    },
  })
  void proc.result.then(({ stderr }) => {
    exitStderr = decoder.decode(stderr.bytes)
  })
  const until = async (reached: () => boolean, label: string): Promise<void> => {
    const deadline = performance.now() + HANG_CAP_MS
    const state = () => `before ${label}; showed [${colours.seen.join()}]\nstdout: ${stdout}`
    while (!reached()) {
      if (exitStderr !== undefined)
        throw new Error(`${socketName}: program ended ${state()}\nstderr: ${exitStderr}`)
      if (performance.now() > deadline)
        throw new Error(`${socketName}: nothing happened ${state()}`)
      await waitMs(WAIT_STEP_MS)
    }
  }

  try {
    await until(() => stdout.includes(`${GUEST_LINE.LAST_SWAP}\n`), "the last swap")
    await spec.beforeReturn?.(window)
    /* A hidden page stays hidden until the swap is back: nothing else may end its wait. */
    await until(() => stdout.includes(GUEST_LINE.RETURNED), "the last swap returned")
    visibility.show()
    if (!spec.closes) {
      await until(() => colours.seen.at(-1) === COLOUR.BLUE, "the last frame was shown")
      window.compositor.sendClose()
    }
    /* Let the guest dispatch Wayland events only after the display check. Dispatch can flush. */
    const writer = resume.writable.getWriter()
    await writer.write(RESUME_GUEST)
    await writer.close()
    const result = await proc.result
    return {
      exitCode: result.exit?.kind === "exited" ? result.exit.code : -1,
      stdout,
      stderr: decoder.decode(result.stderr.bytes),
      shown: colours.seen,
      peakBuffers: window.compositor.getPeakBuffers(),
    }
  } catch (error) {
    await proc.kill()
    throw error
  } finally {
    colours.stop()
  }
}

/** The program swaps red frames and a blue one and then draws nothing more. */
export async function runLastFrameCases(
  runtime: Runtime,
  openWindow: OpenLastFrameWindow,
): Promise<LastFrameOutputs> {
  const outputs: Partial<LastFrameOutputs> = {}
  for (const [name, spec] of Object.entries(LAST_FRAME_CASES)) {
    const visibility = new PageVisibility()
    if (spec.hidden) visibility.hide()
    const socketName = `wayland-last-frame-${name}`
    try {
      outputs[name as LastFrameCaseName] = await openWindow(socketName, (window) =>
        runLastFrameCase(runtime, socketName, window, visibility, spec),
      )
    } finally {
      visibility.restore()
    }
  }
  return outputs as LastFrameOutputs
}
