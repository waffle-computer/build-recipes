import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test"
import { chromium, type Browser, type Page } from "playwright"
import {
  WebGpuAdapterNotReadyError,
  waitForWebGpuAdapter,
  type PageWebGpuAdapter,
} from "./chromium-webgpu-adapter.ts"

/* A short test-scoped deadline; the production default is ADAPTER_READY_TIMEOUT_MS. */
const TEST_READY_OPTIONS = { timeoutMs: 1_000, pollMs: 50 } as const
/* Playwright waits 180 s by default. Failing before the hang cap below keeps its error. */
const BROWSER_LAUNCH_TIMEOUT_MS = 30_000
/* Hang cap for the hooks and for each test. */
const TEST_TIMEOUT_MS = 60_000
const NULLS_BEFORE_ADAPTER = 3
const NEVER = -1
const STUB_PAGE = "data:text/html,<!doctype html><title>adapter stub</title>"
const STUB_ADAPTER: PageWebGpuAdapter = {
  vendor: "stub-vendor",
  architecture: "stub-architecture",
  description: "stub adapter",
  isFallbackAdapter: false,
}

interface StubConfig {
  /* How many requestAdapter() calls resolve null first; NEVER keeps resolving null. */
  readonly nulls: number
  readonly adapter: PageWebGpuAdapter
  /* requestAdapter() never settles, like a GPU process that hangs while starting. */
  readonly hangs?: boolean
}

interface StubWindow {
  __requestAdapterCalls?: number
}

setDefaultTimeout(TEST_TIMEOUT_MS)

let browser: Browser

beforeAll(async () => {
  browser = await chromium.launch({ headless: true, timeout: BROWSER_LAUNCH_TIMEOUT_MS })
})

afterAll(async () => {
  await browser?.close()
})

/* Replaces navigator.gpu before any page script runs, the way Chromium behaves while
 * its GPU process is still starting: requestAdapter() resolves null. */
async function openStubPage(config: StubConfig): Promise<Page> {
  const page = await browser.newPage()
  await page.addInitScript(({ nulls, adapter, hangs }: StubConfig) => {
    const state = globalThis as typeof globalThis & StubWindow
    state.__requestAdapterCalls = 0
    const gpu = {
      requestAdapter: async () => {
        state.__requestAdapterCalls = (state.__requestAdapterCalls ?? 0) + 1
        if (hangs) return new Promise<never>(() => undefined)
        const ready = nulls >= 0 && state.__requestAdapterCalls > nulls
        if (!ready) return null
        const { isFallbackAdapter, ...info } = adapter
        return { info: { ...info, isFallbackAdapter } }
      },
    }
    Object.defineProperty(Navigator.prototype, "gpu", { configurable: true, get: () => gpu })
  }, config)
  await page.goto(STUB_PAGE)
  return page
}

function requestAdapterCalls(page: Page): Promise<number> {
  return page.evaluate(
    () => (globalThis as typeof globalThis & StubWindow).__requestAdapterCalls ?? 0,
  )
}

describe("waitForWebGpuAdapter", () => {
  test("throws WebGpuAdapterNotReadyError when requestAdapter keeps resolving null", async () => {
    const page = await openStubPage({ nulls: NEVER, adapter: STUB_ADAPTER })
    try {
      await expect(waitForWebGpuAdapter(page, TEST_READY_OPTIONS)).rejects.toBeInstanceOf(
        WebGpuAdapterNotReadyError,
      )
    } finally {
      await page.close()
    }
  })

  test("throws WebGpuAdapterNotReadyError when requestAdapter never settles", async () => {
    const page = await openStubPage({ nulls: NEVER, adapter: STUB_ADAPTER, hangs: true })
    try {
      await expect(waitForWebGpuAdapter(page, TEST_READY_OPTIONS)).rejects.toBeInstanceOf(
        WebGpuAdapterNotReadyError,
      )
    } finally {
      await page.close()
    }
  })

  test("returns the adapter once requestAdapter stops resolving null", async () => {
    const page = await openStubPage({ nulls: NULLS_BEFORE_ADAPTER, adapter: STUB_ADAPTER })
    try {
      const adapter = await waitForWebGpuAdapter(page, TEST_READY_OPTIONS)
      expect(adapter).toEqual(STUB_ADAPTER)
      expect(await requestAdapterCalls(page)).toBe(NULLS_BEFORE_ADAPTER + 1)
    } finally {
      await page.close()
    }
  })
})
