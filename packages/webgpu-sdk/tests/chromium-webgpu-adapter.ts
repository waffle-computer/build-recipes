import assert from "node:assert/strict"
import { setTimeout as sleep } from "node:timers/promises"
import { chromium, type Browser, type LaunchOptions, type Page } from "playwright"

/**
 * Which WebGPU adapter a Chromium E2E run gets. SwiftShader is the hosted-CI
 * default and the same on every host; hardware selects the machine's GPU and is
 * chosen with WEBGPU_E2E_ADAPTER=hardware on a host that has one.
 */
export const WEBGPU_ADAPTER_MODE = {
  SWIFTSHADER: "swiftshader",
  HARDWARE: "hardware",
} as const

export type WebGpuAdapterMode = (typeof WEBGPU_ADAPTER_MODE)[keyof typeof WEBGPU_ADAPTER_MODE]

export const WEBGPU_ADAPTER_ENV = "WEBGPU_E2E_ADAPTER"

/* A browser on another machine: the Playwright browser server's websocket, reached
 * through a tunnel, and the fixed port that machine forwards back to this test server
 * so the page stays on a cross-origin-isolated 127.0.0.1 origin. */
export const WEBGPU_BROWSER_WS_ENV = "WEBGPU_E2E_BROWSER_WS"
export const WEBGPU_SERVER_PORT_ENV = "WEBGPU_E2E_SERVER_PORT"

const EPHEMERAL_PORT = 0

/* Chromium answers the first requestAdapter() with null while its GPU process is still
 * bringing up a hardware Vulkan adapter (measured on Chromium 159 with an NVIDIA driver,
 * where the null lasts up to ~3 s). Pages wait for an adapter before anything asks for one. */
export const ADAPTER_READY_TIMEOUT_MS = 20_000
const ADAPTER_READY_POLL_MS = 250

const SWIFTSHADER_ARCHITECTURE = "swiftshader"
const ADAPTER_LOG_PREFIX = "WEBGPU_E2E_ADAPTER"

/* The adapter a page on the test origin gets for the same request the runtime makes. */
export interface PageWebGpuAdapter {
  readonly vendor: string
  readonly architecture: string
  readonly description: string
  readonly isFallbackAdapter: boolean | null
}

const ADAPTER_LABEL: Readonly<Record<WebGpuAdapterMode, string>> = {
  [WEBGPU_ADAPTER_MODE.SWIFTSHADER]: "SwiftShader",
  [WEBGPU_ADAPTER_MODE.HARDWARE]: "hardware GPU",
}

const SWIFTSHADER_ARGS = [
  "--enable-unsafe-webgpu",
  "--enable-features=Vulkan",
  "--use-vulkan=swiftshader",
  "--use-webgpu-adapter=swiftshader",
  "--use-angle=swiftshader",
  "--disable-vulkan-surface",
] as const

/* Measured on Chromium 159 headless shell with an NVIDIA Vulkan driver: these flags
 * surface the discrete adapter to requestAdapter({ powerPreference: "high-performance" }). */
const LINUX_HARDWARE_ARGS = [
  "--enable-unsafe-webgpu",
  "--enable-features=Vulkan",
  "--use-vulkan=native",
  "--use-angle=vulkan",
  "--disable-vulkan-surface",
  "--ignore-gpu-blocklist",
] as const

/* Measured on Chromium 159 headless shell on Apple M1: without the Metal ANGLE
 * backend the shell hands out SwiftShader; with it, the Metal 3 adapter. */
const MAC_HARDWARE_ARGS = [
  "--enable-unsafe-webgpu",
  "--ignore-gpu-blocklist",
  "--use-angle=metal",
  "--enable-features=Metal",
] as const

const HARDWARE_ARGS_BY_PLATFORM: Partial<Record<NodeJS.Platform, readonly string[]>> = {
  linux: LINUX_HARDWARE_ARGS,
  darwin: MAC_HARDWARE_ARGS,
}

function isAdapterMode(value: string): value is WebGpuAdapterMode {
  return Object.values<string>(WEBGPU_ADAPTER_MODE).includes(value)
}

export function webGpuAdapterMode(): WebGpuAdapterMode {
  const value = process.env[WEBGPU_ADAPTER_ENV] ?? WEBGPU_ADAPTER_MODE.SWIFTSHADER
  if (!isAdapterMode(value)) {
    throw new Error(
      `${WEBGPU_ADAPTER_ENV}=${value} is not one of ${Object.values(WEBGPU_ADAPTER_MODE).join(", ")}`,
    )
  }
  return value
}

export function webGpuAdapterLabel(mode: WebGpuAdapterMode): string {
  return ADAPTER_LABEL[mode]
}

export function chromiumWebGpuLaunchOptions(mode: WebGpuAdapterMode): LaunchOptions {
  if (mode === WEBGPU_ADAPTER_MODE.SWIFTSHADER) {
    return { headless: true, args: Array.from(SWIFTSHADER_ARGS) }
  }
  const args = HARDWARE_ARGS_BY_PLATFORM[process.platform]
  if (!args) {
    throw new Error(`No hardware WebGPU Chromium flags for platform ${process.platform}`)
  }
  return { headless: true, args: Array.from(args) }
}

export function openWebGpuChromium(mode: WebGpuAdapterMode): Promise<Browser> {
  const wsEndpoint = process.env[WEBGPU_BROWSER_WS_ENV]
  if (wsEndpoint) return chromium.connect(wsEndpoint)
  return chromium.launch(chromiumWebGpuLaunchOptions(mode))
}

export function webGpuE2eServerPort(): number {
  const value = process.env[WEBGPU_SERVER_PORT_ENV]
  if (value === undefined) return EPHEMERAL_PORT
  const port = Number(value)
  if (!Number.isInteger(port) || port <= EPHEMERAL_PORT) {
    throw new Error(`${WEBGPU_SERVER_PORT_ENV}=${value} is not a TCP port`)
  }
  return port
}

/* The slice of the WebGPU DOM API this check reads; the repo carries no @webgpu/types. */
interface PageGpu {
  requestAdapter(options: { powerPreference: string }): Promise<{
    readonly info: {
      readonly vendor: string
      readonly architecture: string
      readonly description: string
      readonly isFallbackAdapter?: boolean
    }
  } | null>
}

/* The named failure of waitForWebGpuAdapter: the browser never offered an adapter. */
export class WebGpuAdapterNotReadyError extends Error {
  override readonly name = "WebGpuAdapterNotReadyError"
}

function readPageAdapter(page: Page): Promise<PageWebGpuAdapter | null> {
  return page.evaluate(async () => {
    const gpu = (navigator as Navigator & { readonly gpu?: PageGpu }).gpu
    const adapter = await gpu?.requestAdapter({ powerPreference: "high-performance" })
    if (!adapter) return null
    const info = adapter.info
    return {
      vendor: info.vendor,
      architecture: info.architecture,
      description: info.description,
      isFallbackAdapter:
        typeof info.isFallbackAdapter === "boolean" ? info.isFallbackAdapter : null,
    }
  })
}

export interface AdapterReadyOptions {
  /* How long the page may go without an adapter; tests pass a short one. */
  readonly timeoutMs?: number
  readonly pollMs?: number
}

/**
 * Asks the page for an adapter (the same request the runtime makes) until it gets one,
 * so a guest is never the first to ask while Chromium's GPU process starts. The loop
 * runs here, one page.evaluate per attempt, and throws WebGpuAdapterNotReadyError once
 * the deadline passes without an adapter.
 */
export async function waitForWebGpuAdapter(
  page: Page,
  options: AdapterReadyOptions = {},
): Promise<PageWebGpuAdapter> {
  const timeoutMs = options.timeoutMs ?? ADAPTER_READY_TIMEOUT_MS
  const pollMs = options.pollMs ?? ADAPTER_READY_POLL_MS
  const deadline = performance.now() + timeoutMs
  let attempts = 0
  for (;;) {
    attempts += 1
    const adapter = await readPageAdapterBefore(page, deadline)
    if (adapter) return adapter
    if (performance.now() + pollMs > deadline) {
      throw new WebGpuAdapterNotReadyError(
        `navigator.gpu offered no WebGPU adapter in ${attempts} requests over ${timeoutMs} ms`,
      )
    }
    await sleep(pollMs)
  }
}

/* One attempt, bounded by the overall deadline: a requestAdapter() that never settles
 * counts as no adapter instead of holding the wait past timeoutMs. */
async function readPageAdapterBefore(
  page: Page,
  deadline: number,
): Promise<PageWebGpuAdapter | null> {
  const abandon = new AbortController()
  const request = readPageAdapter(page)
  /* An abandoned evaluate rejects when the page closes; that is expected, not a failure. */
  request.catch(() => undefined)
  const expired = sleep(Math.max(0, deadline - performance.now()), null, {
    signal: abandon.signal,
  }).catch(() => null)
  try {
    return await Promise.race([request, expired])
  } finally {
    abandon.abort()
  }
}

function isSwiftShader(adapter: PageWebGpuAdapter): boolean {
  return (
    adapter.architecture === SWIFTSHADER_ARCHITECTURE ||
    adapter.description.toLowerCase().includes(SWIFTSHADER_ARCHITECTURE)
  )
}

/**
 * Waits for the page's adapter, asserts that it is the one the mode promises, and logs
 * it as one WEBGPU_E2E_ADAPTER JSON line. Hardware mode fails on a fallback adapter, on
 * SwiftShader, or when the browser cannot say whether the adapter is a fallback.
 */
export async function verifyWebGpuAdapter(
  mode: WebGpuAdapterMode,
  page: Page,
): Promise<PageWebGpuAdapter> {
  const adapter = await waitForWebGpuAdapter(page)
  console.log(`${ADAPTER_LOG_PREFIX} ${JSON.stringify({ mode, ...adapter })}`)
  if (mode === WEBGPU_ADAPTER_MODE.SWIFTSHADER) {
    assert.ok(isSwiftShader(adapter), `SwiftShader mode got ${JSON.stringify(adapter)}`)
    return adapter
  }
  assert.equal(
    adapter.isFallbackAdapter,
    false,
    `Hardware mode needs a non-fallback adapter, got ${JSON.stringify(adapter)}`,
  )
  assert.ok(!isSwiftShader(adapter), `Hardware mode got SwiftShader: ${JSON.stringify(adapter)}`)
  return adapter
}
