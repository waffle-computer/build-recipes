import { chromium, type Browser, type LaunchOptions } from "playwright"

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
