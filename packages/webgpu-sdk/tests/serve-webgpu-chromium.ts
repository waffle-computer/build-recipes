import { chromium } from "playwright"
import {
  chromiumWebGpuLaunchOptions,
  webGpuAdapterLabel,
  webGpuAdapterMode,
} from "./chromium-webgpu-adapter.ts"

/**
 * Runs on the machine with the GPU: serves a Chromium launched with that machine's
 * WebGPU flags until interrupted. The E2E suites connect to it with
 * WEBGPU_E2E_BROWSER_WS. It stops on SIGHUP too, so the SSH session (with a pty) that
 * carries the tunnels owns its lifetime. Usage: bun serve-webgpu-chromium.ts <port> <ws-path>
 */
const [portArg, wsPath] = process.argv.slice(2)
const port = Number(portArg)
if (!Number.isInteger(port) || !wsPath?.startsWith("/")) {
  throw new Error("Usage: bun serve-webgpu-chromium.ts <port> </ws-path>")
}
const mode = webGpuAdapterMode()
const server = await chromium.launchServer({
  ...chromiumWebGpuLaunchOptions(mode),
  host: "127.0.0.1",
  port,
  wsPath,
})
console.log(`WEBGPU_CHROMIUM_SERVER ${webGpuAdapterLabel(mode)} ${server.wsEndpoint()}`)

function close(): void {
  void server.close().then(() => process.exit(0))
}
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  process.on(signal, close)
}
