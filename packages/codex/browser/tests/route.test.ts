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
  for (const path of ["/token", "/v1/dns", "/v1/tcp"]) {
    const response = await routes.handle(new Request(origin + path, { method: "POST" }), server)
    expect(response?.status).toBe(403)
  }
  expect(await request("/other")).toBeNull()
  const token = await request("/token")
  expect(token?.status).toBe(200)
  expect(token?.headers.get("cache-control")).toBe("no-store")
  expect(routes.config.tcp.destinations.map((d) => d.host)).toEqual(Array.from(CODEX_HOSTS))
  routes.dispose()
  expect((await request("/token"))?.status).toBe(503)
})

test("DNS and TCP stay on the configured relay and owned connections close", async () => {
  const upstreamClosed = Promise.withResolvers<void>()
  const relay = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request, server) {
      if (request.headers.get("origin") !== "https://relay.invalid")
        return new Response(null, { status: 403 })
      if (new URL(request.url).pathname === "/v1/tcp") {
        if (server.upgrade(request)) return
        return new Response(null, { status: 400 })
      }
      if (request.headers.get("authorization") !== "Bearer fixture")
        return new Response(null, { status: 403 })
      return new Response(await request.arrayBuffer(), {
        headers: { "content-type": "application/dns-message" },
      })
    },
    websocket: {
      close() {
        upstreamClosed.resolve()
      },
      message(client, message) {
        client.send(message)
      },
    },
  })
  const routes = relayRoutes({ port: relay.port!, secret, origin })
  const web = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    websocket: routes.websocket,
    async fetch(request, server) {
      const answer = await routes.handle(request, server)
      return answer === null ? new Response(null, { status: 404 }) : answer
    },
  })
  try {
    const bytes = new Uint8Array([1, 2, 3])
    const answer = await fetch(new URL("/v1/dns", web.url), {
      method: "POST",
      body: bytes,
      headers: { origin, authorization: "Bearer fixture" },
    })
    expect(answer.status).toBe(200)
    expect(await answer.bytes()).toEqual(bytes)
    const Socket = WebSocket as typeof WebSocket & {
      new (url: string, options: { headers: { origin: string } }): WebSocket
    }
    const socket = new Socket("ws://127.0.0.1:" + web.port + "/v1/tcp", { headers: { origin } })
    const closed = Promise.withResolvers<void>()
    socket.onclose = () => closed.resolve()
    const response = Promise.withResolvers<boolean>()
    socket.onopen = () => socket.send("test")
    socket.onmessage = (event) => response.resolve(event.data === "test")
    socket.onerror = () => response.resolve(false)
    expect(await response.promise).toBe(true)
    socket.close()
    await closed.promise
    await upstreamClosed.promise
    const second = new Socket("ws://127.0.0.1:" + web.port + "/v1/tcp", { headers: { origin } })
    const ending = Promise.withResolvers<void>()
    second.onclose = () => ending.resolve()
    second.onopen = () => routes.dispose()
    await ending.promise
  } finally {
    routes.dispose()
    await web.stop(true)
    await relay.stop(true)
  }
})

test("DNS returns a short 503 if the relay stops", async () => {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() })
  const routes = relayRoutes({ port: server.port!, secret, origin })
  await server.stop(true)
  try {
    const response = await routes.handle(
      new Request(origin + "/v1/dns", { method: "POST", headers: { origin } }),
      { upgrade: () => false },
    )
    expect(response?.status).toBe(503)
    expect(await response?.text()).toBe("")
  } finally {
    routes.dispose()
  }
})
