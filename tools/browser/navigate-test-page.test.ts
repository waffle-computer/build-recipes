import { expect, test } from "bun:test"
import type { Page, Route } from "playwright"
import { BROWSER_ENGINE, type BrowserEngine } from "../release-schema.ts"
import { navigateTestPage, type NavigationPage } from "./navigate-test-page.ts"

const TARGET = "http://127.0.0.1:4100/?argv=%5B%22a.b%22%5D&env=(x)"
const TIMEOUT_MS = 30_000

function recordingPage(engine: BrowserEngine, goto: () => Promise<null> = async () => null) {
  const steps: string[] = []
  const routes: { readonly matches: unknown; readonly handler: unknown }[] = []
  const page = {
    context: () => ({ browser: () => ({ browserType: () => ({ name: () => engine }) }) }),
    route: async (matches: unknown, handler: unknown) => {
      steps.push("route")
      routes.push({ matches, handler })
    },
    unroute: async (matches: unknown, handler: unknown) => {
      steps.push("unroute")
      expect(routes.pop()).toEqual({ matches, handler })
    },
    goto: async (target: string, options: Parameters<Page["goto"]>[1]) => {
      steps.push(`goto ${target} ${options?.timeout}`)
      return goto()
    },
  } as unknown as NavigationPage
  return { page, steps, routes }
}

test("WebKit intercepts exactly the document request while goto runs", async () => {
  const fallbacks: string[] = []
  const { page, steps, routes } = recordingPage(BROWSER_ENGINE.WEBKIT, async () => {
    const [route] = routes
    const matches = route?.matches as RegExp
    expect(matches.test(TARGET)).toBe(true)
    expect(matches.test("http://127.0.0.1:4100/assets/main.js")).toBe(false)
    expect(matches.test(`${TARGET}&more=1`)).toBe(false)
    const handler = route?.handler as (route: Route) => Promise<void>
    await handler({ fallback: async () => void fallbacks.push("fallback") } as unknown as Route)
    return null
  })
  await navigateTestPage(page, `${TARGET}#fragment`, TIMEOUT_MS)
  expect(steps).toEqual(["route", `goto ${TARGET}#fragment ${TIMEOUT_MS}`, "unroute"])
  expect(fallbacks).toEqual(["fallback"])
  expect(routes).toEqual([])
})

test("WebKit removes the route and keeps the error when goto fails", async () => {
  const { page, steps, routes } = recordingPage(BROWSER_ENGINE.WEBKIT, async () => {
    throw new Error("refused")
  })
  await expect(navigateTestPage(page, TARGET, TIMEOUT_MS)).rejects.toThrow("refused")
  expect(steps.at(-1)).toBe("unroute")
  expect(routes).toEqual([])
})

test("Chromium and Firefox navigate without interception", async () => {
  for (const engine of [BROWSER_ENGINE.CHROMIUM, BROWSER_ENGINE.FIREFOX]) {
    const { page, steps } = recordingPage(engine)
    await navigateTestPage(page, TARGET, TIMEOUT_MS)
    expect(steps).toEqual([`goto ${TARGET} ${TIMEOUT_MS}`])
  }
})
