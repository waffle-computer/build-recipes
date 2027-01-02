import { test, expect } from "bun:test"
import { relayRoutes } from "../server/route.ts"
import { CODEX_HOSTS } from "../network.ts"
const origin = "https://guest.example"
const secret = "x".repeat(32)
test("the three routes belong to one origin and one relay", async () => {
  const routes = relayRoutes({ port: 8080, secret, origin })
  const server = {
    upgrade: () => {
      throw new Error("unexpected upgrade")
    },
  }
  const request = (path: string, source = origin) =>
    routes.handle(
      new Request(origin + path, { method: "POST", headers: { origin: source } }),
      server,
    )
  for (const path of ["/token", "/v1/dns", "/v1/tcp"])
    for (const source of [
      "",
      "null",
      "http://guest.example",
      "https://elsewhere.example",
      "https://guest.example:9000",
    ])
      expect((await request(path, source))?.status).toBe(403)
  expect(await request("/other")).toBeNull()
  const token = await request("/token")
  expect(token?.status).toBe(200)
  expect(token?.headers.get("cache-control")).toBe("no-store")
  expect(routes.config.tcp.destinations.map((d) => d.host)).toEqual(Array.from(CODEX_HOSTS))
  routes.dispose()
  expect((await request("/token"))?.status).toBe(503)
})
