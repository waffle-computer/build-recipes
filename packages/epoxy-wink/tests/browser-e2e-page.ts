import { createRuntime, type PreparedReceipt } from "@waffle-os/runtime"

const GUEST_PATH = "/bin/epoxy-wink-test"
const EXIT_KIND_EXITED = "exited"
const UNKNOWN_EXIT_CODE = -1
const ADAPTER_READY_ATTEMPTS = 40
const ADAPTER_READY_DELAY_MS = 250

export interface EpoxyAdapterInfo {
  readonly vendor: string
  readonly architecture: string
  readonly device: string
  readonly description: string
  readonly isFallbackAdapter: boolean
  readonly maxComputeInvocationsPerWorkgroup: number
}

export interface EpoxyE2eOutput {
  readonly adapter: EpoxyAdapterInfo | null
  readonly exitCode: number
  readonly stdout: string
  readonly stderr: string
}

async function fetchOk(url: string): Promise<Response> {
  const response = await fetch(url)
  if (!response.ok) throw new Error(`Failed to fetch ${url}: HTTP ${response.status}`)
  return response
}

function describeAdapter(adapter: GPUAdapter): EpoxyAdapterInfo {
  const info = adapter.info
  return {
    vendor: info.vendor,
    architecture: info.architecture,
    device: info.device,
    description: info.description,
    isFallbackAdapter: Boolean((info as { isFallbackAdapter?: boolean }).isFallbackAdapter),
    maxComputeInvocationsPerWorkgroup: adapter.limits.maxComputeInvocationsPerWorkgroup,
  }
}

/* Wait until the browser offers an adapter with Wink's power preference, and describe it for the
 * receipt. On a hardware Vulkan adapter, Chromium resolves requestAdapter() to null while its GPU
 * process is still starting, so the guest must not be the first to ask. */
async function waitForAdapter(): Promise<EpoxyAdapterInfo | null> {
  for (let attempt = 0; attempt < ADAPTER_READY_ATTEMPTS; attempt += 1) {
    const adapter = await navigator.gpu?.requestAdapter({ powerPreference: "high-performance" })
    if (adapter) return describeAdapter(adapter)
    await new Promise((resolve) => setTimeout(resolve, ADAPTER_READY_DELAY_MS))
  }
  return null
}

async function runEpoxyE2e(): Promise<EpoxyE2eOutput> {
  const adapter = await waitForAdapter()
  const receipt = (await (
    await fetchOk("/wasm/epoxy-wink-test.receipt.json")
  ).json()) as PreparedReceipt
  const runtime = createRuntime({
    workers: {
      fs: new URL("/workers/fs.js", location.origin),
      processOwner: new URL("/workers/process-owner.js", location.origin),
      preview1: new URL("/workers/preview1.js", location.origin),
      notification: new URL("/workers/notification.js", location.origin),
      display: new URL("/workers/display.js", location.origin),
    },
    filesystem: { storage: "memory" },
    preparedReceipts: [receipt],
  })
  try {
    await runtime.filesystem.mkdirp("/bin")
    const bytes = new Uint8Array(await (await fetchOk("/wasm/epoxy-wink-test.wasm")).arrayBuffer())
    await runtime.filesystem.writeFile(GUEST_PATH, bytes, { mode: 0o755 })
    const display = await runtime.display()
    const session = display.createGraphicsSession(() => {})
    const run = await runtime.run(GUEST_PATH, [], { graphics: session })
    const decoder = new TextDecoder()
    return {
      adapter,
      exitCode: run.exit?.kind === EXIT_KIND_EXITED ? run.exit.code : UNKNOWN_EXIT_CODE,
      stdout: decoder.decode(run.stdout.bytes),
      stderr: decoder.decode(run.stderr.bytes),
    }
  } finally {
    await runtime.dispose()
  }
}

Object.assign(globalThis, { __runEpoxyE2e: runEpoxyE2e })
